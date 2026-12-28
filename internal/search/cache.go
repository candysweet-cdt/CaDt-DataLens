package search

// cache.go：AI search_text 的短生命周期分页结果缓存（纯内存、可失效、有界）。
//
// 缓存的是「搜索摘要」：排序后的匹配文件清单 + 每文件命中数 + 大文件稀疏定位检查点，
// 不含正文、不含 SearchHit 预览。第一页扫描产出摘要后，后续 offset/limit 翻页直接复用
// 摘要，只为当前页的文件按 offset 重读并生成预览——不再重复整树遍历与全量正文匹配。
//
// 预算（集中定义的常量，超限直接不缓存 / 淘汰最久未用）：
//   - TTL 30 秒（惰性清理，不建定时器）
//   - 最多 16 个查询条目
//   - 总内存估算上限 32 MiB（按字符串/切片/检查点的主要开销估算，见 summaryBytes）
//
// 一致性与失效语义：
//   - 缓存键包含 根路径 / 数据容器 / 全部影响匹配集合与排序的参数 / ignore 规则指纹 /
//     隐私遮罩指纹；不同工作区、不同授权作用域、不同 search-ignore 或 .gitignore 内容互不命中。
//   - 版本戳按根隔离（cacheVersion{global, root}）：无关工作区的失效不会破坏其他根的缓存能力。
//   - 读取旧摘要用 acquire（同一锁内取摘要 + 版本戳）；使用后按身份/版本确认有效性，
//     失效只按自己持有的摘要身份丢弃（discardIfSame），不误删并发新请求发布的新摘要，
//     也不擅自提升版本影响其他请求。
//   - 真实工作区变化通知走 invalidateRoot：提升该根版本 + 删除该根条目 + 记录有界失效记录；
//     失效记录让下一次 offset>0 的重新扫描能报告 SnapshotChanged（区分于 TTL/LRU 未命中）。
//   - 不缓存：已取消、被时间预算截断、结果不完整（文件读取失败 / 超长正则行跳过）的搜索。
//   - offset=0 的调用默认全新扫描（不读缓存），只有 offset>0 的翻页才复用最近摘要。

import (
	"context"
	"crypto/sha256"
	"datalens/internal/appdata"
	"encoding/binary"
	"encoding/hex"
	"hash"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	searchCacheTTLSeconds = 30
	searchCacheTTL        = searchCacheTTLSeconds * time.Second
	searchCacheMaxEntries = 16
	searchCacheMaxBytes   = 32 << 20
	// searchInvalidatedMaxEntries：失效记录上限（FIFO 淘汰 + TTL 惰性清理）。
	searchInvalidatedMaxEntries = 64
	// searchRootVersionCap：单根版本戳表上限（防永久增长的 map）。
	searchRootVersionCap = 64
	// searchCacheKeyVersion / searchCacheSortVersion：缓存键里的算法版本位——
	// 排序规则或摘要结构改动后自增，旧进程的摘要自然失效。
	searchCacheKeyVersion  = "v1"
	searchCacheSortVersion = "v1"
)

// fileCheckpoint 大文件稀疏定位检查点：记录某一行的起始字节偏移、行号，以及该行之前
// 已经数过的命中数。翻到深页时从「命中序号 ≤ 目标 offset」的最近检查点续扫，避免从
// 数百 MiB 文件开头重读。仅大文件（> searchMaxFileSize）且命中数 > 0 时记录。
type fileCheckpoint struct {
	ByteOffset int64
	Line       int // 1-based：该检查点所在行的行号
	HitOrdinal int // 该行之前（不含该行）的累计命中数
	// 上下文恢复点：最多 searchMaxContext 行前文的最早一行起点。分页带 context 时从这里续扫，
	// 保证检查点线之前的 Before 上下文完整（不会从检查点行才起读而丢前文）。
	CtxOffset     int64
	CtxLine       int
	CtxHitOrdinal int
}

// dirStamp 是「目录结构指纹」的一项：扫描时访问过的目录及其 mtime。
// 目录 mtime 只在目录项新增 / 删除 / 重命名时变化（内容改写不动它）——用它检测
// 新增匹配文件、文件删除 / 重命名 / 移动，而无需每次翻页重新 WalkDir 整棵树。
type dirStamp struct {
	Path        string
	ModTimeNano int64
}

// fileStamp 是「未命中文件的元数据指纹」：原本不匹配的文件若被改写为匹配文件，
// 只能靠它的大小 / mtime 变化发现（翻页不重新读正文）。
type fileStamp struct {
	Path        string
	Size        int64
	ModTimeNano int64
}

// rankedFile 摘要里的单个匹配文件（不含正文与预览）。
type rankedFile struct {
	Path        string
	Name        string
	Dir         string
	Tier        int
	Penalty     int
	NameOnly    bool
	NameHit     bool // 文件名命中查询词（排序键）
	NameExact   bool // 文件名与查询词精确相等（排序键）
	FuzzySplit  bool // 模糊模式的子序列命中（排序键）
	Count       int
	Large       bool
	Size        int64
	ModTimeNano int64
	Checkpoints []fileCheckpoint
}

// searchSummary 一次完整扫描的不可变摘要（排序后）。发布进缓存后不再修改。
type searchSummary struct {
	Key              string
	Root             string // 规范化扫描根（工作区级失效时按根匹配删除条目）
	Created          time.Time
	StartSeq         uint64 // 逻辑请求启动序号（并发时较晚启动的成功扫描优先；重试不改变它）
	Ranked           []rankedFile
	Unmatched        []fileStamp // 扫描过但未命中的文件元数据（原不匹配文件被改写为命中时据此失效）
	Dirs             []dirStamp  // 扫描访问过的目录结构指纹（新增 / 删除 / 重命名据此失效）
	FilesScanned     int
	LargeFiles       int
	SkippedFiles     int // 扫描失败/被跳过的文件数（结果不完整时非 0）
	SkippedRegexLine int // 超长行跳过正则的行数
	Truncated        bool
	IncompleteReason string
	Bytes            int64
}

// rankedTotal content 模式的命中总数：内容命中按 Count 计，文件名兜底命中按 1 计
// （与旧 scanAdvancedPage 的 max(1, count) 口径一致）。
func (sum *searchSummary) rankedTotal() int {
	total := 0
	for i := range sum.Ranked {
		n := sum.Ranked[i].Count
		if n < 1 {
			n = 1
		}
		total += n
	}
	return total
}

// summaryBytes 估算摘要占用的内存（字符串 + 切片 + 检查点 + 结构体开销），
// 不是仅算结构体自身大小。
func summaryBytes(sum *searchSummary) int64 {
	if sum == nil {
		return 0
	}
	var b int64 = 320 // summary 结构体本身（保守估算）
	for i := range sum.Ranked {
		r := &sum.Ranked[i]
		b += 144 // rankedFile 结构体
		b += int64(len(r.Path) + len(r.Name) + len(r.Dir))
		b += int64(len(r.Checkpoints)) * 64 // fileCheckpoint 48B + 切片开销 + 对齐
	}
	for i := range sum.Unmatched {
		b += 64 + int64(len(sum.Unmatched[i].Path))
	}
	for i := range sum.Dirs {
		b += 48 + int64(len(sum.Dirs[i].Path))
	}
	b += int64(len(sum.IncompleteReason) + len(sum.Root) + len(sum.Key))
	return b
}

type cacheEntry struct {
	summary  *searchSummary
	lastUsed uint64
}

// cacheVersion 是工作区内容版本戳：global 只在全量清理（root=""）时变化，root 是单根
// 失效版本。不同工作区互不影响（无关根的失效不会破坏其他根的缓存能力）。
type cacheVersion struct {
	global uint64
	root   uint64
}

// pageCache 有界 LRU 缓存（线程安全）。条目发布后只读；淘汰仅从 map 摘除引用，
// 已拿到摘要指针的并发读者不受影响。
type pageCache struct {
	mu      sync.Mutex
	entries map[string]*cacheEntry
	bytes   int64
	clock   uint64
	// 版本戳（按根隔离，见 cacheVersion）：扫描开始时记录，发布 / 页后校验时比对。
	globalVersion uint64
	rootVersions  map[string]uint64
	rootOrder     []string
	// invalidated 有界失效记录：工作区根被主动失效（watcher / 工作区关闭）时，记录被删
	// 条目的缓存键（不含摘要/正文），供下一次 offset>0 请求报告 SnapshotChanged。
	invalidated      map[string]time.Time
	invalidatedOrder []string
}

func newPageCache() *pageCache {
	return &pageCache{
		entries:      map[string]*cacheEntry{},
		rootVersions: map[string]uint64{},
		invalidated:  map[string]time.Time{},
	}
}

func (c *pageCache) versionLocked(normRoot string) cacheVersion {
	return cacheVersion{global: c.globalVersion, root: c.rootVersions[normRoot]}
}

// versionFor 返回某扫描根当前的内容版本戳。
func (c *pageCache) versionFor(root string) cacheVersion {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.versionLocked(normalizeCacheRoot(root))
}

// acquire 在同一锁区间取得摘要、其根版本戳与条目存在性：避免 get 与 version 分步取的竞态。
// TTL 过期条目惰性删除（不产生失效记录）。返回的摘要只读。
func (c *pageCache) acquire(key string, now time.Time) (*searchSummary, cacheVersion, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok {
		return nil, cacheVersion{}, false
	}
	if now.Sub(e.summary.Created) > searchCacheTTL {
		c.bytes -= e.summary.Bytes
		delete(c.entries, key)
		return nil, cacheVersion{}, false
	}
	c.clock++
	e.lastUsed = c.clock
	return e.summary, c.versionLocked(e.summary.Root), true
}

// get 是 acquire 的简化包装（测试用）：取摘要，TTL 过期惰性删除。
func (c *pageCache) get(key string, now time.Time) (*searchSummary, bool) {
	sum, _, ok := c.acquire(key, now)
	return sum, ok
}

// put 写入摘要（测试与单线程场景用：按当前根版本发布）。
func (c *pageCache) put(sum *searchSummary, now time.Time) {
	c.putIfVersion(sum, c.versionFor(sum.Root), now)
}

// putIfVersion 写入摘要：在缓存锁内原子校验根版本与启动序号。
//   - 版本（global + root）与缓存当前不一致 → 放弃发布（在飞旧扫描不写回过期摘要；
//     其他无关根的事件不影响本根发布）。
//   - 同 key 已有更晚启动的成功扫描（StartSeq 更大）→ 不覆盖（较早开始的逻辑请求，
//     即使重试较晚，也不得覆盖较新的有效摘要）。
//   - 超出单条预算或不合格（截断 / 不完整）的摘要不缓存。
//   - 发布成功后清除该 key 的失效记录（新结果已就位，不再提示旧失效）。
func (c *pageCache) putIfVersion(sum *searchSummary, version cacheVersion, now time.Time) bool {
	if sum == nil || sum.Truncated || sum.IncompleteReason != "" {
		return false
	}
	sum.Bytes = summaryBytes(sum)
	if sum.Bytes > searchCacheMaxBytes {
		return false
	}
	normRoot := normalizeCacheRoot(sum.Root)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.versionLocked(normRoot) != version {
		return false
	}
	c.purgeExpiredLocked(now)
	c.clock++
	if old, ok := c.entries[sum.Key]; ok {
		if old.summary.StartSeq > sum.StartSeq {
			return false
		}
		if old.summary.StartSeq == sum.StartSeq && old.summary.Created.After(sum.Created) {
			return false
		}
		c.bytes -= old.summary.Bytes
		delete(c.entries, sum.Key)
	}
	c.entries[sum.Key] = &cacheEntry{summary: sum, lastUsed: c.clock}
	c.bytes += sum.Bytes
	c.clearInvalidatedLocked(sum.Key)
	c.evictLocked()
	return true
}

func (c *pageCache) purgeExpiredLocked(now time.Time) {
	for k, e := range c.entries {
		if now.Sub(e.summary.Created) > searchCacheTTL {
			c.bytes -= e.summary.Bytes
			delete(c.entries, k)
		}
	}
	for len(c.invalidatedOrder) > 0 {
		k := c.invalidatedOrder[0]
		ts, ok := c.invalidated[k]
		if ok && now.Sub(ts) <= searchCacheTTL {
			break
		}
		delete(c.invalidated, k)
		c.invalidatedOrder = c.invalidatedOrder[1:]
	}
}

func (c *pageCache) evictLocked() {
	for len(c.entries) > searchCacheMaxEntries || c.bytes > searchCacheMaxBytes {
		var oldestKey string
		var oldest uint64
		first := true
		for k, e := range c.entries {
			if first || e.lastUsed < oldest {
				oldest, oldestKey, first = e.lastUsed, k, false
			}
		}
		if oldestKey == "" {
			break
		}
		c.bytes -= c.entries[oldestKey].summary.Bytes
		delete(c.entries, oldestKey)
	}
}

// isCurrent 判断缓存条目仍是「同一份摘要」且该根版本未变（生成页面后的身份复核）。
// 不更新访问时钟，不做 IO。
func (c *pageCache) isCurrent(key string, expected *searchSummary, ver cacheVersion) bool {
	if expected == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.versionLocked(normalizeCacheRoot(expected.Root)) != ver {
		return false
	}
	e, ok := c.entries[key]
	return ok && e.summary == expected
}

// discardIfSame 只按身份丢弃「自己读取的那一份旧摘要」：当前条目已被替换时什么也不做。
// 不修改任何版本戳（避免因身份比较失败干扰其他请求的版本与发布）。
func (c *pageCache) discardIfSame(key string, expected *searchSummary) bool {
	if expected == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok || e.summary != expected {
		return false
	}
	c.bytes -= e.summary.Bytes
	delete(c.entries, key)
	return true
}

// deleteIfMatch 是 discardIfSame 的兼容别名（按身份删除）。
func (c *pageCache) deleteIfMatch(key string, expected *searchSummary) bool {
	return c.discardIfSame(key, expected)
}

// markInvalidatedLocked 记录「该 key 的旧摘要在工作区变化时被主动失效」，有界并惰性清理。
func (c *pageCache) markInvalidatedLocked(key string, now time.Time) {
	if key == "" {
		return
	}
	if _, exists := c.invalidated[key]; exists {
		c.invalidated[key] = now
		return
	}
	c.invalidated[key] = now
	c.invalidatedOrder = append(c.invalidatedOrder, key)
	for len(c.invalidatedOrder) > searchInvalidatedMaxEntries {
		old := c.invalidatedOrder[0]
		c.invalidatedOrder = c.invalidatedOrder[1:]
		delete(c.invalidated, old)
	}
}

// takeInvalidated 消耗某 key 的失效记录（一次性）：true = 该查询曾有分页摘要并因实际
// 工作区变化被主动失效，下一次重新扫描的结果应报告 SnapshotChanged。
func (c *pageCache) takeInvalidated(key string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.purgeExpiredLocked(now)
	if _, ok := c.invalidated[key]; !ok {
		return false
	}
	c.clearInvalidatedLocked(key)
	return true
}

func (c *pageCache) clearInvalidatedLocked(key string) {
	if _, ok := c.invalidated[key]; !ok {
		return
	}
	delete(c.invalidated, key)
	for i, k := range c.invalidatedOrder {
		if k == key {
			c.invalidatedOrder = append(c.invalidatedOrder[:i], c.invalidatedOrder[i+1:]...)
			break
		}
	}
}

// invalidatedCount 是测试接缝：清理过期后当前失效记录条数。
func (c *pageCache) invalidatedCount(now time.Time) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.purgeExpiredLocked(now)
	return len(c.invalidated)
}

// invalidateRoot 是「真实工作区变化通知」（宿主文件事件 / 工作区关闭 / 切换）：
//   - 只提升该根的版本戳（root 为空串 = 全局清空并提升 global 版本）；
//   - 删除该根下的缓存条目，并为其缓存键记录有界失效记录（供后续翻页报告 SnapshotChanged）；
//   - 无关根的版本与缓存不受影响。
func (c *pageCache) invalidateRoot(root string) {
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	c.purgeExpiredLocked(now)
	if strings.TrimSpace(root) == "" {
		c.globalVersion++
		for k, e := range c.entries {
			c.markInvalidatedLocked(k, now)
			c.bytes -= e.summary.Bytes
		}
		c.entries = map[string]*cacheEntry{}
		c.bytes = 0
		return
	}
	norm := normalizeCacheRoot(root)
	c.bumpRootVersionLocked(norm)
	for k, e := range c.entries {
		if rootWithinCachePath(e.summary.Root, norm) {
			c.markInvalidatedLocked(k, now)
			c.bytes -= e.summary.Bytes
			delete(c.entries, k)
		}
	}
}

func (c *pageCache) bumpRootVersionLocked(normRoot string) {
	if _, exists := c.rootVersions[normRoot]; !exists {
		c.rootOrder = append(c.rootOrder, normRoot)
	}
	c.rootVersions[normRoot]++
	for len(c.rootOrder) > searchRootVersionCap {
		old := c.rootOrder[0]
		c.rootOrder = c.rootOrder[1:]
		delete(c.rootVersions, old)
	}
}

// rootWithinCachePath 判断规范化路径 child 是否等于 parent 或位于其下。
func rootWithinCachePath(child, parent string) bool {
	if child == "" || parent == "" {
		return false
	}
	return child == parent || strings.HasPrefix(child, parent+"/")
}

// delete 删除指定条目（测试用无身份删除口；失效路径用 discardIfSame / invalidateRoot）。
func (c *pageCache) delete(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.entries[key]; ok {
		c.bytes -= e.summary.Bytes
		delete(c.entries, key)
	}
}

// InvalidateWorkspaceCache 是宿主侧失效入口（文件监听事件 / 工作区关闭 / 工作区切换）。
// 导出为包级函数而不是 Searcher 的方法：不会被 Wails 提升成前端可调绑定。
func InvalidateWorkspaceCache(s *Searcher, root string) {
	if s == nil {
		return
	}
	s.pageCacheStore().invalidateRoot(root)
}

// CancelAllSearches 取消该 Searcher 上全部在飞搜索任务（应用退出时由宿主调用）。
// 同样保持为包级函数，不暴露成前端绑定。
func CancelAllSearches(s *Searcher) {
	if s == nil {
		return
	}
	reg := s.taskRegistry()
	reg.mu.Lock()
	for _, t := range reg.active {
		t.cancel()
	}
	reg.mu.Unlock()
}

// entryCount 是测试接缝：当前缓存条目数。
func (c *pageCache) entryCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}

// totalBytes 是测试接缝：当前缓存总内存估算。
func (c *pageCache) totalBytes() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.bytes
}

// pageCacheStore 懒初始化 Searcher 的分页缓存。
func (s *Searcher) pageCacheStore() *pageCache {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	if s.cache == nil {
		s.cache = newPageCache()
	}
	return s.cache
}

// searchStats 每次搜索的测试/诊断计数器（挂在 Searcher 实例上，无包级全局状态）。
type searchStats struct {
	walks              atomic.Int64 // 整树遍历次数
	filesScanned       atomic.Int64 // 计数阶段扫描文件数
	pageFilesRead      atomic.Int64 // 当前页重读的文件数
	cacheHits          atomic.Int64
	cacheMisses        atomic.Int64
	largeFiles         atomic.Int64
	metaChecks         atomic.Int64 // 缓存校验 / 发布校验执行的元数据 stat 次数（文件 + 目录）
	consistencyRetries atomic.Int64 // 一致性恢复重试次数（首次尝试之外的重试）
}

// statsSnapshot 测试接缝：读一份计数器快照。
func (s *Searcher) statsSnapshot() map[string]int64 {
	return map[string]int64{
		"walks":              s.stats.walks.Load(),
		"filesScanned":       s.stats.filesScanned.Load(),
		"pageFilesRead":      s.stats.pageFilesRead.Load(),
		"cacheHits":          s.stats.cacheHits.Load(),
		"cacheMisses":        s.stats.cacheMisses.Load(),
		"largeFiles":         s.stats.largeFiles.Load(),
		"metaChecks":         s.stats.metaChecks.Load(),
		"consistencyRetries": s.stats.consistencyRetries.Load(),
	}
}

// searchCacheKey 构造缓存键：sha256 汇总按长度前缀编码的全部字段（避免未转义字符串拼接
// 造成不同参数组合碰撞）。字段覆盖：根路径、数据容器、所有影响匹配集合 / 排序 / 可见性
// 的参数、ignore 规则指纹（search-ignore 与 .gitignore 的内容版本）与隐私遮罩指纹。
// offset / limit / context / outputMode 不进键——同一摘要可安全派生这些视图。
func (s *Searcher) searchCacheKey(root string, spec *searchSpec) string {
	container := ""
	if s.DataContainer != nil {
		if resolved, err := s.DataContainer(root); err == nil {
			container = resolved
		}
	}
	gitRoot := root
	if st, err := os.Stat(root); err == nil && !st.IsDir() {
		gitRoot = filepath.Dir(root)
	}
	ignoreBase := root
	if container != "" {
		ignoreBase = container
	}
	h := sha256.New()
	for _, field := range []string{
		searchCacheKeyVersion,
		searchCacheSortVersion,
		normalizeCacheRoot(root),
		normalizeCacheRoot(container),
		spec.query,
		boolField(spec.caseSensitive),
		boolField(spec.regex),
		boolField(spec.wholeWord),
		boolField(spec.fuzzy),
		boolField(spec.fileOnly),
		boolField(spec.includeIgnored),
		spec.pattern,
		spec.exclude,
		fingerprintFile(filepath.Join(ignoreBase, ".cadt", "config", "search-ignore")),
		fingerprintFile(filepath.Join(gitRoot, ".gitignore")),
		// 隐私遮罩指纹：应用数据目录 / ai-turn-review 目录的存在与状态决定 TurnReviewScanMask
		// 是否生效，状态变化后旧摘要不得命中（不复用「容器路径」冒充完整授权作用域）。
		privacyFingerprint(root),
	} {
		writeKeyField(h, field)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func normalizeCacheRoot(p string) string {
	p = filepath.ToSlash(filepath.Clean(strings.TrimSpace(p)))
	if runtime.GOOS == "windows" {
		p = strings.ToLower(p)
	}
	return p
}

func boolField(v bool) string {
	if v {
		return "1"
	}
	return "0"
}

func writeKeyField(h hash.Hash, field string) {
	var n [4]byte
	binary.LittleEndian.PutUint32(n[:], uint32(len(field)))
	h.Write(n[:])
	h.Write([]byte(field))
}

// privacyFingerprint 描述影响可见范围的隐私遮罩状态（appdata 根 + ai-turn-review 目录
// 是否存在及其 mtime + 当前根是否被隐私遮罩挡住的判定）。变化即缓存键变化。
func privacyFingerprint(root string) string {
	base := appdata.Root()
	private := filepath.Join(base, appdata.TurnReviewDir)
	state := "absent"
	if st, err := os.Stat(private); err == nil {
		state = "dir:" + strconv.FormatInt(st.ModTime().UnixNano(), 10) + ":" + strconv.FormatInt(st.Size(), 10)
	}
	return base + "|" + state + "|" + strconv.FormatBool(appdata.BlocksTurnReview(root, false))
}

// summaryStillValid 对摘要做「缓存命中 / 发布前」的完整一致性校验：
//   - 所有目录结构指纹（目录 mtime）未变：新增 / 删除 / 重命名文件或目录都会改动目录 mtime；
//   - 所有已匹配文件（含仅文件名命中的 NameOnly）仍存在且 size / mtime 未变；
//   - 所有扫描过但未命中的文件 size / mtime 未变（原不匹配文件被改写为匹配也能发现）。
//
// 只做元数据 stat（不重新遍历目录树、不重读正文）；大批量时每 256 项检查一次取消。
// 返回 (valid, cancelled)。
func (s *Searcher) summaryStillValid(ctx context.Context, sum *searchSummary) (bool, bool) {
	if sum == nil {
		return false, false
	}
	s.runTestHook("validate")
	checkCancel := func(i int) bool {
		return i%256 == 0 && ctx != nil && ctx.Err() != nil
	}
	for i := range sum.Dirs {
		if checkCancel(i) {
			return false, true
		}
		ds := &sum.Dirs[i]
		st, err := os.Stat(ds.Path)
		s.stats.metaChecks.Add(1)
		if err != nil || !st.IsDir() || st.ModTime().UnixNano() != ds.ModTimeNano {
			return false, false
		}
	}
	for i := range sum.Ranked {
		if checkCancel(i) {
			return false, true
		}
		rf := &sum.Ranked[i]
		st, err := os.Stat(rf.Path)
		s.stats.metaChecks.Add(1)
		if err != nil || st.IsDir() || st.Size() != rf.Size || st.ModTime().UnixNano() != rf.ModTimeNano {
			return false, false
		}
	}
	for i := range sum.Unmatched {
		if checkCancel(i) {
			return false, true
		}
		fs := &sum.Unmatched[i]
		st, err := os.Stat(fs.Path)
		s.stats.metaChecks.Add(1)
		if err != nil || st.IsDir() || st.Size() != fs.Size || st.ModTime().UnixNano() != fs.ModTimeNano {
			return false, false
		}
	}
	return true, false
}

// fingerprintFile 文件内容版本指纹（不存在 / 不可读返回固定空标记）。
// 用 大小 + mtime 判定变化：ignore 规则文件被改动后下一次搜索自动换键，不会命中旧摘要。
func fingerprintFile(path string) string {
	st, err := os.Stat(path)
	if err != nil {
		return "absent"
	}
	if st.IsDir() {
		return "dir"
	}
	buf := make([]byte, 0, 64)
	buf = append(buf, path...)
	buf = append(buf, '|')
	buf = binary.LittleEndian.AppendUint64(buf, uint64(st.Size()))
	buf = append(buf, '|')
	buf = binary.LittleEndian.AppendUint64(buf, uint64(st.ModTime().UnixNano()))
	return string(buf)
}
