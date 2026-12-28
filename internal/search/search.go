package search

import (
	"bufio"
	"bytes"
	"context"
	"datalens/internal/appdata"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

// ===== 搜索器与过滤规则 =====
// Searcher 工作区检索与 glob 引擎。搜索本身按调用独立（无跨调用可变逻辑状态），
// 只额外持有：搜索取消注册表（cancel.go）、短生命周期分页缓存（cache.go）与测试计数器。
type Searcher struct {
	// DataContainer returns the host-resolved workspace data container. nil keeps
	// the legacy in-project .cadt lookup.
	DataContainer func(workspace string) (string, error)

	initMu  sync.Mutex
	tasks   *searchTaskRegistry
	cache   *pageCache
	stats   searchStats
	scanSeq atomic.Uint64 // 搜索启动序号（单调递增：并发时较晚启动的成功扫描优先发布）
	// testHook 是测试用的阶段同步/屏障接缝（nil 时零开销；仅同包测试设置）。
	testHook func(stage string)
}

const (
	searchMaxFileSize    = 4 << 20
	searchMaxLineBytes   = 1 << 20
	searchMaxResults     = 400 // 旧入口（SearchWorkspace 等）的默认，保留兼容
	searchDefaultLimit   = 50  // AI search_text 默认每页条数（与前端 SEARCH_DEFAULT_LIMIT 对齐）
	searchHardMaxResults = 1000
	searchMaxPerFile     = 30
	searchBudget         = 3500 * time.Millisecond
	searchArchiveBudget  = 900 * time.Millisecond  // 归档档（被 .gitignore 忽略）补扫的独立子预算
	searchNameBudget     = 1500 * time.Millisecond // 文件名兜底扫描的独立预算（含整树遍历与打分）
	searchPreviewBefore  = 60
	searchPreviewAfter   = 140
	searchMaxContext     = 3
)

// defaultIgnoreNames 是「默认软忽略目录」的有序表：检索/展示四处（search_text / glob / list_dir / 目录结构导出）经 LoadIgnoreRules 注入为默认规则，用户可在 .cadt/config/search-ignore 用 ! 前缀逐条覆盖（如 !node_modules 放行 node_modules）。
// 顺序固定，保证 rg 的 --glob 输出与测试可预测。安全用途（wipeguard 结构指纹等）不用这张软表，仍走下面由它派生的 searchSkipDirs 硬编码 map。
var defaultIgnoreNames = []string{
	".git", ".svn", ".hg",
	".idea", ".vscode",
	"node_modules", "__pycache__",
	".pytest_cache", ".mypy_cache",
	".gradle", ".cache",
	// Python 虚拟环境：几万个文件、检索无意义
	".venv", "venv", "site-packages",
}

// defaultIgnorePaths 是「默认软忽略」的路径型规则（相对工作区根），由 LoadIgnoreRules 与
// defaultIgnoreNames 一起注入：沙箱探测产物动辄数万文件，内置扫描的收集阶段（searchBudget
// 墙钟）会在它上面耗尽、后面的目录一个都收集不到，根目录检索退化成恒 0 命中
// （2026-12-28：.cadt/release-probes 66,840 文件 / 3.3G）。同样是软忽略，用户可在
// .cadt/config/search-ignore 用 ! 前缀覆盖。
// 注意：不得把 .cadt/tmp 纳入默认忽略 —— AI 中间产物按设计保持可搜（search_test 的
// TestSearchWorkspaceSkipsWorktreeBuiltin 钉住「.cadt/tmp 保留、worktree 跳过」），
// fsops 的 list_dir 同样保留 .cadt/tmp；它量级小且会被存储清理回收。
var defaultIgnorePaths = []string{
	".cadt/release-probes",
}

// searchSkipDirs 硬编码忽略表，仅供安全/正确性用途（wipeguard 结构指纹、cognition drift），
// 不接用户配置。检索/展示四处已改用 defaultIgnoreNames 经 IgnoreRules 软处理。
// 内容由 defaultIgnoreNames 派生，避免两处维护漂移。
var searchSkipDirs = func() map[string]bool {
	m := make(map[string]bool, len(defaultIgnoreNames))
	for _, name := range defaultIgnoreNames {
		m[name] = true
	}
	return m
}()

var searchBinaryExt = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".jfif": true, ".gif": true,
	".bmp": true, ".ico": true, ".webp": true, ".tif": true, ".tiff": true,
	".psd": true, ".avif": true, ".heic": true, ".raw": true,
	".pdf": true, ".zip": true, ".7z": true, ".rar": true, ".gz": true,
	".tar": true, ".bz2": true, ".xz": true, ".exe": true, ".dll": true,
	".so": true, ".dylib": true, ".bin": true, ".pyc": true, ".pyo": true,
	".class": true, ".jar": true, ".war": true, ".mp3": true, ".mp4": true,
	".wav": true, ".ogg": true, ".flac": true, ".woff": true, ".woff2": true,
	".ttf": true, ".otf": true, ".eot": true, ".sqlite": true, ".db": true,
	".wgt": true, ".pak": true, ".zipx": true,
}

// SkipDir 判断目录名是否属于硬编码忽略表（大小写不敏感）。仅供安全/正确性用途
// （wipeguard 结构指纹、cognition drift），它们刻意不接用户配置；检索/展示四处已改用
// LoadIgnoreRules 的默认软规则，用户可用 search-ignore 的 ! 前缀覆盖。
func SkipDir(name string) bool { return searchSkipDirs[strings.ToLower(name)] }

// worktreeSkipPrefix AI 隔离 worktree 的固定父目录（相对主根，正斜杠）。检出副本不进检索
// 与目录树——否则搜一个函数名会命中主根与副本两份；.cadt 其余子目录（含 .cadt/tmp）不受影响。
const worktreeSkipPrefix = ".cadt/worktree"

// SkipPath 按相对路径（相对检索/遍历根，正斜杠）判断是否整棵跳过。rg 路径的排除 glob
// 在 search_rg.go 与本函数口径一致（改这里即两边同步）。根自身（rel 为空或 "."）永不命中
// ——从 worktree 内发起的检索照常工作。
func SkipPath(rel string) bool {
	rel = strings.ToLower(strings.Trim(strings.ReplaceAll(rel, "\\", "/"), "/"))
	if rel == "" || rel == "." {
		return false
	}
	return rel == worktreeSkipPrefix || strings.HasPrefix(rel, worktreeSkipPrefix+"/")
}

// searchArtifactDirs / searchArtifactSuffixes 定义「产物档」：构建输出与依赖目录。
// 命中只降权不排除——工作区本身可能就是一份构建站，产物也必须搜得到，只是排在源码之后。
// 两张表同时驱动 rg 的排除/包含 glob（见 search_rg.go），改这里即两边同步。
var searchArtifactDirs = []string{
	"dist", "build", "out", "target", "bin", "obj",
	"vendor", "coverage", "bower_components",
	".next", ".nuxt", ".output", ".svelte-kit", ".turbo",
}

var searchArtifactSuffixes = []string{".min.js", ".min.css", ".map"}

// searchIsArtifactPath 按路径段/后缀判断是否产物档。O(len(rel))，遍历时每个文件只算一次。
func searchIsArtifactPath(rel string) bool {
	low := strings.ToLower(rel)
	base := low
	if i := strings.LastIndexAny(low, `/\`); i >= 0 {
		base = low[i+1:]
	}
	for _, suffix := range searchArtifactSuffixes {
		if strings.HasSuffix(base, suffix) {
			return true
		}
	}
	rest := low
	for rest != "" {
		i := strings.IndexAny(rest, `/\`)
		seg := rest
		if i >= 0 {
			seg = rest[:i]
			rest = rest[i+1:]
		} else {
			rest = ""
		}
		for _, dir := range searchArtifactDirs {
			if seg == dir {
				return true
			}
		}
	}
	return false
}

// nameHitOf 最终归位用的文件名命中判定（与 sortSearchTier 的档内判定同口径）。
func nameHitOf(name string, spec *searchSpec) bool {
	if spec.fuzzy {
		return fuzzySubsequence(name, spec.needle, spec.caseSensitive)
	}
	return searchNameHit(name, spec.needle, spec.caseSensitive)
}

// searchNameHit 判断查询词是否出现在文件名里（比仅内容命中更强的信号）。
// needle 需由调用方预小写（大小写不敏感时）。
func searchNameHit(name, needle string, caseSensitive bool) bool {
	if needle == "" {
		return false
	}
	if caseSensitive {
		return strings.Contains(name, needle)
	}
	return strings.Contains(strings.ToLower(name), needle)
}

// sortSearchTier 档内排序：文件名精确命中 > 文件名命中 > 非文件名命中，其后路径/行/列升序。
// 模糊模式下文件名命中按子序列判断，并追加一档：字面（连续）命中排在
// 子序列（离散）命中之前。命中数受 maxResults 约束（≤ 千级），排序开销可忽略。
func sortSearchTier(hits []SearchHit, needle string, caseSensitive, fuzzy bool) {
	if len(hits) < 2 {
		return
	}
	nameHit := make(map[string]bool, 8)
	for _, h := range hits {
		if _, ok := nameHit[h.Path]; !ok {
			if fuzzy {
				nameHit[h.Path] = fuzzySubsequence(h.Name, needle, caseSensitive)
			} else {
				nameHit[h.Path] = searchNameHit(h.Name, needle, caseSensitive)
			}
		}
	}
	sort.SliceStable(hits, func(i, j int) bool {
		a, b := hits[i], hits[j]
		// 档 0：档位（rg 主档可能混进归档命名的路径，先按档沉底）
		if a.tier != b.tier {
			return a.tier < b.tier
		}
		// 档 1：文件名精确命中（nameExact）置顶
		if a.nameExact != b.nameExact {
			return a.nameExact
		}
		if an, bn := nameHit[a.Path], nameHit[b.Path]; an != bn {
			return an
		}
		// 同档内降权分低的先：源码 > 文档 > 其它文本（CHANGELOG / 说明页排在实现之后）
		if a.penalty != b.penalty {
			return a.penalty < b.penalty
		}
		if a.fuzzySplit != b.fuzzySplit {
			return !a.fuzzySplit
		}
		if a.Path != b.Path {
			return a.Path < b.Path
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		return a.Column < b.Column
	})
}

// ===== 搜索结果类型 =====
// SearchOptions 高级检索参数（AI search_text 下推；Wails 绑定可直接收该结构）。
// 空字段一律表示「用默认值」——旧参数面（SearchWorkspace / Filtered）走零值即完全兼容。
type SearchOptions struct {
	CaseSensitive  bool   `json:"caseSensitive"`
	Regex          bool   `json:"regex"`
	WholeWord      bool   `json:"wholeWord"`
	Pattern        string `json:"pattern"`        // 包含通配（filePattern）
	ExcludePattern string `json:"excludePattern"` // 排除通配（globMatchPath 语义）
	OutputMode     string `json:"outputMode"`     // 空 / content / files / count
	Context        int    `json:"context"`        // 0..3
	MaxResults     int    `json:"maxResults"`     // 旧参数：作为 Limit 的兼容别名，0 = 默认 50
	Offset         int    `json:"offset"`         // 分页起点（按命中计），0 = 从头；负数按 0
	Limit          int    `json:"limit"`          // 本页条数（按命中计），0 = 默认 50，硬顶 1000
	// FileOnly：root 为单个文件时只扫这一个文件（不向父目录扩散）。
	// 兼容旧行为：FileOnly=false 时文件根仍按父目录扫描（历史语义）。
	FileOnly bool `json:"fileOnly"`
	// IncludeIgnored：本次搜索临时放行所有被忽略目录（默认软规则 + 用户 search-ignore），
	// 仅本次生效、不写配置。二进制扩展名与 worktree 跳过仍保留（硬编码，不受此开关影响）。
	IncludeIgnored bool `json:"includeIgnored"`
	// RequestID：本次调用的搜索任务标识（前端生成，一次搜索一个）。带上后可被
	// CancelSearch(requestID) 取消；为空表示不可取消（兼容旧调用）。
	RequestID string `json:"requestId,omitempty"`
}

// ContextLine 命中行的上下文（行号 + 原文），前后各最多 searchMaxContext 行。
type ContextLine struct {
	Line int    `json:"line"`
	Text string `json:"text"`
}

type SearchHit struct {
	Path       string        `json:"path"`
	Name       string        `json:"name"`
	Dir        string        `json:"dir"`
	Line       int           `json:"line"`
	Column     int           `json:"column"`
	Length     int           `json:"length"`
	Preview    string        `json:"preview"`
	MatchStart int           `json:"matchStart"`
	MatchEnd   int           `json:"matchEnd"`
	Before     []ContextLine `json:"before,omitempty"`
	After      []ContextLine `json:"after,omitempty"`
	// fuzzySplit 标记子序列（离散）命中，仅用于排序分档，不进 JSON。
	fuzzySplit bool
	// nameExact 标记文件名与查询词精确相等（大小写不敏感），排序时提到所有命中之前。
	// 仅用于排序分档，不进 JSON。
	nameExact bool
	// nameHit 标记文件名包含查询词（模糊模式为子序列）；最终归位时排在非文件名命中之前。
	// 仅用于排序分档，不进 JSON。
	nameHit bool
	// nameOnly 标记文件名兜底命中：文件名含查询词但内容零命中（无行号/列号）。
	NameOnly bool `json:"nameOnly,omitempty"`
	// tier 是 pathPenalty 切出的档位（0 源码 / 1 产物 / 2 归档），仅用于排序与拼接，不进 JSON。
	// 档内顺序仍由 sortSearchTier 的既有键决定，保证与改动前一致。
	tier int
	// penalty 是 pathPenalty 的原始分（tier 由它切出）：tier 相同时分低的排前面
	// （源码 > 文档 > 其它文本），不进 JSON。
	penalty int
}

// FileCount outputMode=count 时的单文件命中数。
type FileCount struct {
	Path  string `json:"path"`
	Count int    `json:"count"`
}

type SearchResult struct {
	Hits      []SearchHit `json:"hits"`
	Truncated bool        `json:"truncated"`
	Files     int         `json:"files"`
	// Oversized 现在表示「超过 4 MiB、经流式扫描的大文件数」（旧版是未搜正文的跳过数）。
	Oversized int `json:"oversized,omitempty"`
	// Cancelled：搜索被用户主动取消（与 Truncated / 零命中语义互斥，绝不当作「没有匹配」）。
	Cancelled bool `json:"cancelled,omitempty"`
	// IncompleteReason：结果不完整的人类可读原因（超时 / 超长正则行跳过 / 读取失败）。
	IncompleteReason string `json:"incompleteReason,omitempty"`
	// SkippedFiles：读取失败被跳过的文件数；SkippedLines：超长行跳过正则的行数。
	SkippedFiles int `json:"skippedFiles,omitempty"`
	SkippedLines int `json:"skippedLines,omitempty"`
	// CacheHit：本次翻页复用了短生命周期摘要缓存（内部诊断，前端不向模型输出）。
	CacheHit bool `json:"cacheHit,omitempty"`
	// SnapshotChanged：分页缓存因文件变化失效并已重新完整扫描。
	SnapshotChanged bool `json:"snapshotChanged,omitempty"`
	// pageStale：当前页重读时文件已变化或读取中断（不发布缓存；缓存命中路径据此重扫）。
	pageStale bool
	// pageOverBudget：生成当前页阶段超出独立预算（不发布缓存，区别于扫描阶段超时）。
	pageOverBudget bool
	// Total/Returned/Offset 是分页回报：total 为本次扫描到的命中总数（切片前），
	// returned 为本页实际返回条数，offset 为本页起点。前端据此提示「用 offset 继续取」。
	Total    int `json:"total"`
	Returned int `json:"returned"`
	Offset   int `json:"offset"`
	// ArtifactSkipped 表示源码档已吃满结果上限、产物档根本没去扫（仅当被上限截住时为 true）。
	ArtifactSkipped bool `json:"artifactSkipped,omitempty"`
	// FileList 仅 outputMode=files 填充：有命中的文件（按排序后的命中顺序去重）。
	FileList []string `json:"fileList,omitempty"`
	// Counts 仅 outputMode=count 填充：每文件命中数（同上顺序）。
	Counts []FileCount `json:"counts,omitempty"`
}

// ===== 预览与大小写折叠匹配 =====
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func buildSearchPreview(line string, byteIdx, byteLen int) (string, int, int) {
	if byteIdx < 0 {
		byteIdx = 0
	}
	if byteIdx > len(line) {
		byteIdx = len(line)
	}
	if byteIdx+byteLen > len(line) {
		byteLen = len(line) - byteIdx
	}
	startByte := byteIdx
	for n := 0; n < searchPreviewBefore && startByte > 0; n++ {
		_, size := utf8.DecodeLastRuneInString(line[:startByte])
		startByte -= size
	}
	endByte := byteIdx + byteLen
	for n := 0; n < searchPreviewAfter && endByte < len(line); n++ {
		_, size := utf8.DecodeRuneInString(line[endByte:])
		endByte += size
	}
	prefix := startByte > 0
	suffix := endByte < len(line)
	var b strings.Builder
	b.Grow(endByte - startByte + 8)
	if prefix {
		b.WriteRune('…')
	}
	b.WriteString(line[startByte:endByte])
	if suffix {
		b.WriteRune('…')
	}
	start := utf16Len(line[startByte:byteIdx])
	if prefix {
		start++
	}
	end := start + utf16Len(line[byteIdx:byteIdx+byteLen])
	return b.String(), start, end
}

func isASCIIString(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

func asciiLowerByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

// indexFoldASCII 在纯 ASCII 文本上做大小写不敏感查找，避免逐行 strings.ToLower 分配。
func indexFoldASCII(s, needle string) int {
	if needle == "" {
		return 0
	}
	first := asciiLowerByte(needle[0])
	for i := 0; i+len(needle) <= len(s); i++ {
		if asciiLowerByte(s[i]) != first {
			continue
		}
		match := true
		for j := 1; j < len(needle); j++ {
			if asciiLowerByte(s[i+j]) != asciiLowerByte(needle[j]) {
				match = false
				break
			}
		}
		if match {
			return i
		}
	}
	return -1
}

// foldFindFrom 在原行上从 from 开始做大小写不敏感查找，返回命中区间 [start, end)。与「两侧各自 ToLower 再比对」同口径的逐 rune 折叠（unicode.ToLower 相等即命中），但偏移始终落在原行上。用于 ToLower 会改变字节长度的行（见 findMatches 的 foldRune）。
// 匹配区域的字节宽度可能与 needle 不同（如 needle 里的 "i" 可折叠命中 2 字节的 İ），end 必须按实际消耗的 rune 宽度算，不能取 start+len(needle)。
func foldFindFrom(line, needle string, from int) (int, int, bool) {
	want := make([]rune, 0, len(needle))
	for _, r := range needle {
		want = append(want, unicode.ToLower(r))
	}
	for i := from; i < len(line); {
		if end, ok := foldMatchAt(line[i:], want); ok {
			return i, i + end, true
		}
		_, size := utf8.DecodeRuneInString(line[i:])
		if size == 0 {
			break
		}
		i += size
	}
	return 0, 0, false
}

// foldMatchAt 判断 s 开头是否折叠等于 want 的 rune 序列，返回消耗的字节数。
func foldMatchAt(s string, want []rune) (int, bool) {
	pos := 0
	for _, r := range want {
		if pos >= len(s) {
			return 0, false
		}
		cr, size := utf8.DecodeRuneInString(s[pos:])
		if cr != r && unicode.ToLower(cr) != r {
			return 0, false
		}
		pos += size
	}
	return pos, true
}

// ===== 搜索规格构造 =====
// searchSpec 一次检索的归一化参数（内部用，不进 Wails 绑定）。
// 两条扫描路径（rg / 内置）共用同一份 spec，保证参数语义不漂移。
type searchSpec struct {
	advanced       bool
	privateMask    func(string, os.DirEntry) bool
	query          string
	needle         string // 模式化后小写（字面量 / fuzzy 用）
	caseSensitive  bool
	fuzzy          bool
	regex          bool
	wholeWord      bool
	re             *regexp.Regexp
	pattern        string
	exclude        string
	maxResults     int
	offset         int // 分页起点（按命中计）
	limit          int // 本页条数（按命中计）
	context        int
	outputMode     string
	fileOnly       bool
	includeIgnored bool         // 本次临时放行全部目录忽略规则（不写配置）
	requestID      string       // 搜索任务标识（取消用，不进缓存键）
	ignore         *IgnoreRules // 用户自定义排除表（search-ignore），按扫描根加载
	git            *IgnoreRules // 根 .gitignore，只用于降权打分（不是排除依据）
	// tierCache 同一次检索内「相对路径 → 档位/降权分」的缓存。收集阶段与
	// appendWorkspaceNameHits 会对同一个文件各算一遍，.gitignore 是逐文件列举式
	// （行数 = 规则数）时第二遍纯重复。只由 searchWorkspace 主 goroutine 与
	// runRgPass 单趟写入；scanSearchJobs 的 worker 不调用 pathTier，故不加锁。
	tierCache map[string]tierRank
}

func newSearchSpec(query string, opts SearchOptions) (*searchSpec, error) {
	spec := &searchSpec{
		query:          query,
		caseSensitive:  opts.CaseSensitive,
		regex:          opts.Regex,
		wholeWord:      opts.WholeWord,
		pattern:        strings.TrimSpace(opts.Pattern),
		exclude:        strings.TrimSpace(opts.ExcludePattern),
		outputMode:     strings.ToLower(strings.TrimSpace(opts.OutputMode)),
		context:        opts.Context,
		maxResults:     opts.MaxResults, // 旧参数兼容（作为 limit 别名）
		offset:         opts.Offset,
		limit:          opts.Limit,
		fileOnly:       opts.FileOnly,
		includeIgnored: opts.IncludeIgnored,
		requestID:      strings.TrimSpace(opts.RequestID),
	}
	if spec.outputMode == "" {
		spec.outputMode = "content"
	}
	if spec.outputMode != "content" && spec.outputMode != "files" && spec.outputMode != "count" {
		return nil, errors.New("outputMode 只支持 content / files / count")
	}
	if spec.context < 0 {
		spec.context = 0
	}
	if spec.context > searchMaxContext {
		spec.context = searchMaxContext
	}
	// 分页：limit 默认 50（旧 maxResults 作为兼容别名），offset 负数归零。
	if spec.limit <= 0 {
		if spec.maxResults > 0 {
			spec.limit = spec.maxResults // 旧参数兼容
		} else {
			spec.limit = searchDefaultLimit
		}
	}
	if spec.limit > searchHardMaxResults {
		spec.limit = searchHardMaxResults
	}
	if spec.offset < 0 {
		spec.offset = 0
	}
	spec.advanced = true
	if spec.regex {
		pat := spec.query
		if !spec.caseSensitive {
			pat = "(?i)" + pat
		}
		if spec.wholeWord {
			pat = `\b(?:` + pat + `)\b`
		}
		re, err := regexp.Compile(pat)
		if err != nil {
			// RE2 刻意不支持前瞻/后顾与反向引用（换 PCRE 会引入依赖并失去线性时间保证）。
			// 模型常写 JS 风格正则踩坑，报错里直接点明限制与可行替代，省一轮试错。
			return nil, errors.New("正则表达式无效：" + err.Error() +
				"（不支持前瞻 (?=)/(?!) 、后顾 (?<=)/(?<!) 与反向引用；" +
				"只需匹配字面文本请用 regex=false，否则改用兼容写法）")
		}
		spec.re = re
	} else {
		needle := query
		if !spec.caseSensitive {
			needle = strings.ToLower(query)
		}
		spec.needle = needle
	}
	return spec, nil
}

// legacySearchSpec 老绑定（SearchWorkspace / Filtered / Fuzzy）的零选项适配。
func legacySearchSpec(query string, caseSensitive bool, maxResults int, pattern string, fuzzy bool) *searchSpec {
	needle := query
	if !caseSensitive {
		needle = strings.ToLower(query)
	}
	if maxResults <= 0 || maxResults > searchHardMaxResults {
		maxResults = searchMaxResults
	}
	return &searchSpec{
		query:         query,
		needle:        needle,
		caseSensitive: caseSensitive,
		fuzzy:         fuzzy,
		pattern:       strings.TrimSpace(pattern),
		outputMode:    "content",
		maxResults:    maxResults,
		limit:         maxResults, // 旧入口不分页：limit = 全部，offset=0
	}
}

func isWordByte(b byte) bool {
	return b == '_' || (b >= '0' && b <= '9') || (b >= 'a' && b <= 'z') ||
		(b >= 'A' && b <= 'Z') || b >= 0x80 // 非 ASCII 字节按「词字符」保守处理
}

// ===== 匹配与上下文 =====
// findMatches 返回一行内所有命中的字节区间 [start, end)。
// 正则模式用 Go regexp（RE2，线性时间，无灾难性回溯）；字面量模式沿用 ASCII 折叠快路径。
func (spec *searchSpec) findMatches(line string) [][2]int {
	spans, _ := spec.matchWindow(line, 0, -1)
	return spans
}

// matchWindow 仅保存当前页需要的区间。limit=0 只计数，-1 沿用旧入口的全部匹配。
func (spec *searchSpec) matchWindow(line string, skip, limit int) ([][2]int, int) {
	return spec.matchWindowCtx(context.Background(), line, skip, limit)
}

// matchWindowCtx 与 matchWindow 同语义；ctx 取消时尽快停止密集命中循环（每 4096 次
// 匹配检查一次）。返回的计数可能因取消而不完整，调用方应在返回后检查 ctx.Err()。
// 单次正则匹配本身不可抢占（RE2 线性时间，超长行已有独立跳过预算），属诚实边界。
func (spec *searchSpec) matchWindowCtx(ctx context.Context, line string, skip, limit int) ([][2]int, int) {
	if spec.regex {
		// 超长行密集命中时，统计阶段避免构造数百万个索引。
		if limit == 0 && len(line) > 8192 {
			n := 0
			spec.re.ReplaceAllStringFunc(line, func(string) string {
				n++
				return ""
			})
			return nil, n
		}
		bound := -1
		if limit > 0 && skip < len(line)+1 {
			bound = skip + limit
		}
		locs := spec.re.FindAllStringIndex(line, bound)
		if limit == 0 || skip >= len(locs) {
			return nil, len(locs)
		}
		out := make([][2]int, 0, len(locs)-skip)
		for _, loc := range locs[skip:] {
			out = append(out, [2]int{loc[0], loc[1]})
		}
		return out, len(locs)
	}
	needle := spec.needle
	if needle == "" {
		return nil, 0
	}
	foldASCII := !spec.caseSensitive && isASCIIString(needle) && isASCIIString(line)
	haystack := line
	if !spec.caseSensitive && !foldASCII {
		haystack = strings.ToLower(line)
	}
	// ToLower 个别 rune 会变长：非法 UTF-8 字节逐个替换成 3 字节 U+FFFD，
	// U+023A Ⱥ / U+023E Ⱦ 小写后 2→3 字节。降写串上的命中偏移套回原行会越界
	// （全局搜索闪退根因，与 sessionindex 的 makeSearchSnippet 同款前科）。
	// 长度漂移时放弃降写快路径，改在原行上逐 rune 折叠匹配，区间永远对原行有效。
	foldRune := !spec.caseSensitive && !foldASCII && len(haystack) != len(line)
	if foldRune {
		haystack = line
	}
	var out [][2]int
	count := 0
	from := 0
	for {
		if count > 0 && count%4096 == 0 && ctx != nil && ctx.Err() != nil {
			break // 密集命中期间响应取消（调用方检查 ctx.Err() 判定为取消）
		}
		var idx, end int
		if foldRune {
			var ok bool
			if idx, end, ok = foldFindFrom(line, needle, from); !ok {
				break
			}
		} else {
			var i int
			if foldASCII {
				i = indexFoldASCII(haystack[from:], needle)
			} else {
				i = strings.Index(haystack[from:], needle)
			}
			if i < 0 {
				break
			}
			idx = i + from
			end = idx + len(needle)
		}
		if !spec.wholeWord ||
			!(idx > 0 && isWordByte(line[idx-1])) && !(end < len(line) && isWordByte(line[end])) {
			count++
			if count > skip && limit != 0 {
				out = append(out, [2]int{idx, end})
				if len(out) == limit {
					break
				}
			}
		}
		from = end
		if from >= len(haystack) {
			break
		}
	}
	return out, count
}

// attachContextFromSlice 内置扫描路径：从同文件行数组附上前后文。
func attachContextFromSlice(hit *SearchHit, lines []string, lineIdx, n int) {
	if n <= 0 || lineIdx < 0 || lineIdx >= len(lines) {
		return
	}
	for i := lineIdx - n; i < lineIdx; i++ {
		if i >= 0 {
			hit.Before = append(hit.Before, ContextLine{Line: i + 1, Text: searchContextPreview(lines[i])})
		}
	}
	for i := lineIdx + 1; i <= lineIdx+n && i < len(lines); i++ {
		hit.After = append(hit.After, ContextLine{Line: i + 1, Text: searchContextPreview(lines[i])})
	}
}

// attachContextFromMap rg 路径：context 消息按「路径 → 行号 → 原文」收集，扫描结束后统一回填。
func attachContextFromMap(hits []SearchHit, byPath map[string]map[int]string, n int) {
	if n <= 0 || len(byPath) == 0 {
		return
	}
	for i := range hits {
		lines := byPath[hits[i].Path] // 只取本文件的上下文，绝不串到别的文件
		if len(lines) == 0 {
			continue
		}
		line := hits[i].Line
		for ln := line - n; ln < line; ln++ {
			if text, ok := lines[ln]; ok {
				hits[i].Before = append(hits[i].Before, ContextLine{Line: ln, Text: text})
			}
		}
		for ln := line + 1; ln <= line+n; ln++ {
			if text, ok := lines[ln]; ok {
				hits[i].After = append(hits[i].After, ContextLine{Line: ln, Text: text})
			}
		}
	}
}

// applyOutputMode 把命中的行列表聚合成「文件清单 / 每文件计数」，返回给 AI 时省掉大量 token。
// 两条路径都走这里聚合（rg 侧仍用 --json 收命中，避免 JSON 与 --count 输出形态冲突）。
func applyOutputMode(result *SearchResult, spec *searchSpec) {
	if result == nil {
		return
	}
	switch spec.outputMode {
	case "files":
		seen := make(map[string]bool, len(result.Hits))
		for _, hit := range result.Hits {
			if seen[hit.Path] {
				continue
			}
			seen[hit.Path] = true
			result.FileList = append(result.FileList, hit.Path)
		}
		result.Hits = nil
	case "count":
		counts := make([]FileCount, 0, len(result.Hits))
		index := make(map[string]int, len(result.Hits))
		for _, hit := range result.Hits {
			if i, ok := index[hit.Path]; ok {
				counts[i].Count++
				continue
			}
			index[hit.Path] = len(counts)
			counts = append(counts, FileCount{Path: hit.Path, Count: 1})
		}
		result.Counts = counts
		result.Hits = nil
	}
}

// ===== 文件名命中 =====
type searchFileJob struct {
	nameOnly    bool
	oversized   bool
	large       bool // 超过 searchMaxFileSize：高级检索走流式扫描（stream.go）
	path        string
	name        string
	relDir      string
	tier        int // 0 源码 / 1 产物 / 2 归档，由 spec.pathTier 在遍历时算出
	penalty     int // 降权分（tier 由它切出），档内排序用
	size        int64
	modTimeNano int64
}

type searchFileResult struct {
	count      int
	hits       []SearchHit
	scanned    bool
	overBudget bool
	truncated  bool // Scanner 报错（超长行）导致本文件后面的内容没读
	cancelled  bool // 用户主动取消（搜索 ctx 被取消）
	// skippedLongLines：正则模式下因超长（>4MiB）被整行跳过的行数
	skippedLongLines int
	// checkpoints：大文件在计数阶段记录的稀疏定位检查点（深页续扫用）
	checkpoints []fileCheckpoint
}

// nameHitMax 文件名兜底命中的补充上限：这类命中不读内容、代价可忽略，内容命中把
// maxResults 吃满时也允许在 maxResults 之外追加（否则搜文件名永远被内容命中挤掉）。
const nameHitMax = 50

// buildSearchNameHit 文件名是否命中查询词（模糊模式按子序列），命中则给出预览与高亮区间。
// tier / penalty 由调用方按 spec.pathTier 算好传入——文件名兜底命中也要参与档位排序，否则
// 归档目录里的 plan-session-*.md 会靠「文件名精确」窜到源码之前。
func buildSearchNameHit(path, name, relDir string, tier, penalty int, spec *searchSpec) (SearchHit, bool) {
	if spec.needle == "" {
		return SearchHit{}, false
	}
	var start, end int
	fuzzySplit := false
	if spec.fuzzy {
		var ok bool
		if start, end, ok = fuzzyFind(name, spec.needle, spec.caseSensitive); !ok {
			return SearchHit{}, false
		}
		fuzzySplit = true
	} else {
		spans := spec.findMatches(name)
		if len(spans) == 0 {
			return SearchHit{}, false
		}
		start, end = spans[0][0], spans[len(spans)-1][1]
	}
	preview, mStart, mEnd := buildSearchPreview(name, start, end-start)
	return SearchHit{
		Path:       path,
		Name:       name,
		Dir:        relDir,
		Preview:    preview,
		MatchStart: mStart,
		MatchEnd:   mEnd,
		fuzzySplit: fuzzySplit,
		nameExact:  !spec.fuzzy && strings.EqualFold(name, spec.needle),
		nameHit:    true,
		NameOnly:   true,
		tier:       tier,
		penalty:    penalty,
	}, true
}

// sortHitsByTier 跨趟拼接后的最终归位：档位（源码 → 产物 → 归档）优先，
// 同档内 nameExact 优先、内容命中优先于文件名兜底。稳定排序，档内既有顺序不变。
func sortHitsByTier(hits []SearchHit) {
	if len(hits) < 2 {
		return
	}
	sort.SliceStable(hits, func(i, j int) bool {
		a, b := hits[i], hits[j]
		if a.tier != b.tier {
			return a.tier < b.tier
		}
		if a.nameExact != b.nameExact {
			return a.nameExact
		}
		if a.nameHit != b.nameHit {
			return a.nameHit
		}
		if a.penalty != b.penalty {
			return a.penalty < b.penalty
		}
		return !a.NameOnly && b.NameOnly
	})
}

// appendWorkspaceNameHits 内容命中之外的文件名兜底：文件名含查询词（模糊模式按子序列）且没有内容命中的文件补一条 nameOnly 命中——搜 "icons.js" 也能找到 core/icons.js 本身，二进制文件（logo.png）同样能按名找到。过滤口径与内容扫描一致（skip 目录 / AI worktree / 用户排除表 / filePattern / excludePattern），但不按二进制扩展名排除——文件名命中不读内容。
// rg 路径不产出扫描文件清单，所以统一在两条路径之后走一次只读目录的快速遍历；追加在结果尾部（按路径排序、上限 nameHitMax），内容命中的既有排序与档位不受扰动。放在 applyOutputMode 之前，files/count 模式同样能看到文件名命中。
func appendWorkspaceNameHits(root string, spec *searchSpec, res *SearchResult, deadline time.Time) bool {
	if res == nil || spec.needle == "" {
		return false
	}
	covered := make(map[string]bool, len(res.Hits))
	for i := range res.Hits {
		covered[res.Hits[i].Path] = true
	}
	rootInfo, err := os.Stat(root)
	if err != nil {
		return false
	}
	rootIsFile := !rootInfo.IsDir()
	var hits []SearchHit
	timedOut := false
	walkErr := filepath.WalkDir(root, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr == nil && spec.privateMask != nil && spec.privateMask(path, d) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if timedOut {
			return filepath.SkipAll
		}
		// 兜底扫描同样受墙钟约束：整树遍历 + 每个文件打分同样可能被大规则集拖死，
		// 超预算就停下并把结果标记为不完整，而不是让一次搜索无限期转圈。
		if time.Now().After(deadline) {
			timedOut = true
			return filepath.SkipAll
		}
		if walkErr != nil {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if path != root {
				rel, relErr := filepath.Rel(root, path)
				// AI 隔离 worktree 副本整棵跳过（与内容扫描同口径）
				if relErr == nil && SkipPath(rel) {
					return filepath.SkipDir
				}
				if relErr == nil && spec.ignore.ShouldSkipDir(name, filepath.ToSlash(rel)) {
					return filepath.SkipDir
				}
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		var rel string
		if rootIsFile {
			rel = name
		} else if r, relErr := filepath.Rel(root, path); relErr == nil {
			rel = r
		} else {
			rel = name
		}
		if !rootIsFile && spec.ignore.ShouldSkipFile(name, filepath.ToSlash(rel)) {
			return nil
		}
		if spec.pattern != "" && !globMatchPath(spec.pattern, filepath.ToSlash(rel), name) {
			return nil
		}
		// excludePattern 下推：与内容扫描同口径（globMatchPath 匹配即整文件跳过）
		if spec.exclude != "" && globMatchPath(spec.exclude, filepath.ToSlash(rel), name) {
			return nil
		}
		if covered[path] {
			return nil
		}
		// relDir 与内容扫描同口径：根级文件显示根目录名，子路径文件显示相对目录
		relDir := filepath.Dir(rel)
		if relDir == "." || relDir == "" {
			if rootIsFile {
				relDir = filepath.Base(filepath.Dir(root))
			} else {
				relDir = filepath.Base(root)
			}
		}
		nameTier, namePenalty := nameHitRank(rootIsFile, spec, name, rel)
		if hit, ok := buildSearchNameHit(path, name, relDir, nameTier, namePenalty, spec); ok {
			hits = append(hits, hit)
		}
		return nil
	})
	if len(hits) == 0 || (walkErr != nil && walkErr != filepath.SkipAll) {
		return timedOut
	}
	// 档内 nameExact 优先，其后按路径；档位先于 nameExact——归档目录里的
	// plan-session-*.md 不该因为文件名精确就压过源码命中。
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].tier != hits[j].tier {
			return hits[i].tier < hits[j].tier
		}
		if hits[i].nameExact != hits[j].nameExact {
			return hits[i].nameExact
		}
		return hits[i].Path < hits[j].Path
	})
	if len(hits) > nameHitMax {
		hits = hits[:nameHitMax]
	}
	res.Hits = append(res.Hits, hits...)
	// 按档归位（稳定排序，档内顺序不变）：内容命中排在文件名兜底之前，
	// 归档档整体沉到最底，不再靠「文件名精确」窜到源码之前。
	sortHitsByTier(res.Hits)
	return timedOut
}

// nameHitRank 文件名兜底命中的档位与降权分：文件根（FileOnly）不参与分档，与内容扫描同口径。
func nameHitRank(rootIsFile bool, spec *searchSpec, name, rel string) (tier, penalty int) {
	if rootIsFile {
		return tierSource, 0
	}
	return spec.pathTier(name, rel)
}

// ===== 文件扫描 =====
// scanSearchFile 单文件扫描，工作线程独占缓冲区。高级检索在投递阶段判断截止。
// ctx 是搜索取消信号：每 256 行检查一次，被取消即返回 cancelled（不当作零命中）。
func scanSearchFile(ctx context.Context, job searchFileJob, spec *searchSpec, deadline time.Time, buf []byte) searchFileResult {
	var out searchFileResult
	if job.nameOnly {
		return out
	}
	if !spec.advanced && time.Now().After(deadline) {
		out.overBudget = true
		return out
	}
	f, err := os.Open(job.path)
	if err != nil {
		out.truncated = true
		return out
	}
	defer f.Close()
	head := buf[:8192]
	n, err := f.Read(head)
	if err != nil && err != io.EOF {
		out.truncated = true
		return out
	}
	if bytes.IndexByte(head[:n], 0) >= 0 {
		return out
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		out.truncated = true
		return out
	}
	out.scanned = true
	scanner := bufio.NewScanner(io.LimitReader(f, searchMaxFileSize+1))
	maxLine := searchMaxLineBytes
	if spec.advanced {
		maxLine = searchMaxFileSize + 1
	}
	scanner.Buffer(buf, maxLine)
	lineNo := 0
	// processLine 返回 true 表示单文件命中已满，调用方可以提前收工。
	processLine := func(line string, lineIdx int) bool {
		if line == "" && !(spec.advanced && spec.regex) {
			return false
		}
		hitsBefore := len(out.hits)
		appendHit := func(start, end int, fuzzySplit bool) {
			// 区间先按原行收口再切片：兜底任何上游给出的越界偏移——错一条预览可以
			// 接受，panic 掉整个进程不行（buildSearchPreview 内部本就有同样的收口）。
			start = min(max(start, 0), len(line))
			end = min(max(end, start), len(line))
			visibleEnd := end
			if spec.advanced && end-start > 1024 {
				visibleEnd = start + searchPreviewBytes(line[start:end], 1024)
			}
			preview, mStart, mEnd := buildSearchPreview(line, start, visibleEnd-start)
			hit := SearchHit{
				Path:       job.path,
				Name:       job.name,
				Dir:        job.relDir,
				Line:       lineIdx + 1,
				Column:     utf16Len(line[:start]) + 1,
				Length:     utf16Len(line[start:end]),
				Preview:    preview,
				MatchStart: mStart,
				MatchEnd:   mEnd,
				fuzzySplit: fuzzySplit,
				nameHit:    nameHitOf(job.name, spec),
				tier:       job.tier,
				penalty:    job.penalty,
			}
			out.hits = append(out.hits, hit)
		}
		// 模糊模式：整行先找字面命中（与老路径完全一致），没有再做子序列匹配（fzf 语义）
		var spans [][2]int
		if spec.advanced {
			var n int
			spans, n = spec.matchWindowCtx(ctx, line, max(0, spec.offset-out.count), spec.limit-len(out.hits))
			out.count += n
			if ctx != nil && ctx.Err() != nil {
				out.cancelled = true
				return true
			}
		} else {
			spans = spec.findMatches(line)
		}
		for _, span := range spans {
			appendHit(span[0], span[1], false)
			if spec.advanced {
				if len(out.hits) >= spec.limit {
					return true
				}
				continue
			}
			if len(out.hits) >= searchMaxPerFile {
				return true
			}
		}
		if spec.fuzzy && len(out.hits) == hitsBefore {
			if start, end, ok := fuzzyFind(line, spec.needle, spec.caseSensitive); ok {
				appendHit(start, end, true)
			}
		}
		return !spec.advanced && len(out.hits) >= searchMaxPerFile
	}
	nextLine := func() (string, bool) {
		if !scanner.Scan() {
			return "", false
		}
		lineNo++
		if lineNo%256 == 0 && ctx != nil && ctx.Err() != nil {
			out.cancelled = true
			return "", false
		}
		if !spec.advanced && lineNo%512 == 0 && time.Now().After(deadline) {
			out.overBudget = true
			return "", false
		}
		line := strings.TrimSuffix(scanner.Text(), "\r")
		if lineNo == 1 {
			line = strings.TrimPrefix(line, "\uFEFF")
		}
		return line, true
	}
	if spec.context > 0 {
		// 前后文需要「未来的行」，先把全文读到行数组（单文件 ≤4MB，受既有上限保护）。
		lines := make([]string, 0, 256)
		for {
			line, ok := nextLine()
			if !ok {
				break
			}
			lines = append(lines, line)
		}
		for idx, line := range lines {
			if processLine(line, idx) {
				break
			}
		}
		for i := range out.hits {
			// 此时 lines 已收齐全文，前后文不会因「后文还没读到」而缺半边。
			attachContextFromSlice(&out.hits[i], lines, out.hits[i].Line-1, spec.context)
		}
		markScannerTruncated(scanner, &out)
		return out
	}
	for {
		line, ok := nextLine()
		if !ok {
			break
		}
		if processLine(line, lineNo-1) {
			break
		}
	}
	markScannerTruncated(scanner, &out)
	return out
}

// markScannerTruncated 把 Scanner 的错误反映到结果上：超长行会返回 ErrTooLong
// 并停止扫描，不检查就会把「该行及其后整段」静默当成没有命中。
func markScannerTruncated(scanner *bufio.Scanner, out *searchFileResult) {
	if err := scanner.Err(); err != nil {
		out.truncated = true
	}
}

// ===== 工作区搜索入口 =====
// SearchWorkspace 流式扫描工作区文本文件，不建索引；命中数/单文件命中/耗时均有限额。
func (s *Searcher) SearchWorkspace(root, query string, caseSensitive bool, maxResults int) (*SearchResult, error) {
	return s.searchWorkspace(root, query, legacySearchSpec(query, caseSensitive, maxResults, "", false))
}

// SearchWorkspaceFuzzy 在 SearchWorkspace 的扫描与限额之上启用 fzf 式子序列匹配：
// 每行先找字面命中（与普通模式完全一致），整行没有字面命中时再找「字符按序出现」
// 的最小窗口；窗口超过 fuzzyMaxWindow 个字符视为无意义命中，直接丢弃。
// 子序列匹配没有 rg 对应能力，此模式固定走内置扫描（共用同一个 searchBudget）。
func (s *Searcher) SearchWorkspaceFuzzy(root, query string, caseSensitive bool, maxResults int) (*SearchResult, error) {
	return s.searchWorkspace(root, query, legacySearchSpec(query, caseSensitive, maxResults, "", true))
}

// SearchWorkspaceFiltered 与 SearchWorkspace 同源，但只保留 filePattern 通配匹配的文件命中。
// pattern 语义与 globMatchPath 一致；AI 的 search_text 把 filePattern 下推到这里，
// 避免无关文件的命中先占满结果窗口（前端仍保留一次兜底过滤）。
func (s *Searcher) SearchWorkspaceFiltered(root, query string, caseSensitive bool, maxResults int, pattern string) (*SearchResult, error) {
	return s.searchWorkspace(root, query, legacySearchSpec(query, caseSensitive, maxResults, pattern, false))
}

// SearchWorkspaceAdvanced 是 AI search_text 的高级入口：正则 / 全词 / 包含与排除通配 /
// 结果条数 / files+count 聚合 / 前后文。参数全部收在一个结构里（Wails 直接绑定），
// 旧三个入口保留零值兼容，UI 的全局搜索完全不受影响。
func (s *Searcher) SearchWorkspaceAdvanced(root, query string, opts SearchOptions) (*SearchResult, error) {
	spec, err := newSearchSpec(query, opts)
	if err != nil {
		return nil, err
	}
	return s.searchWorkspace(root, query, spec)
}

func (s *Searcher) searchWorkspace(root, query string, spec *searchSpec) (*SearchResult, error) {
	return s.searchWorkspaceCtx(context.Background(), root, query, spec)
}

func (s *Searcher) searchWorkspaceCtx(ctx context.Context, root, query string, spec *searchSpec) (*SearchResult, error) {
	root = strings.TrimSpace(root)
	if root == "" {
		return nil, errors.New("未打开工作区目录")
	}
	info, err := os.Stat(root)
	if err != nil {
		return nil, err
	}
	// FileOnly：文件根保持原样，两条扫描路径都只扫这一个文件；
	// 未开 FileOnly 时保留历史语义（文件根扩散到父目录）。
	spec.fileOnly = spec.fileOnly && !info.IsDir()
	if !info.IsDir() && !spec.fileOnly {
		root = filepath.Dir(root)
	}
	if appdata.BlocksTurnReview(root, false) {
		return nil, appdata.ErrPrivateReview
	}
	if !spec.fileOnly {
		spec.privateMask = appdata.TurnReviewScanMask(root)
	}
	if query == "" {
		return &SearchResult{}, nil
	}
	// 用户排除表按最终扫描根加载（文件根已扩散到父目录时从父目录读配置）。
	// IncludeIgnored=true 时留 nil：shouldSkip/globArgs 对 nil 安全返回 false/nil，
	// 即本次临时放行全部目录忽略规则（仅内存、不写配置）；二进制与 worktree 跳过不受影响。
	if !spec.includeIgnored {
		spec.ignore = s.ignoreRules(root)
	}
	// 根 .gitignore 只用于降权打分（不作为排除依据，includeIgnored 也不影响它）：
	// 被忽略的目录仍可搜到，只是排到归档档——AI 需要能搜到 .cadt/memory / patches。
	gitRoot := root
	if st, statErr := os.Stat(root); statErr == nil && !st.IsDir() {
		gitRoot = filepath.Dir(root)
	}
	spec.git = loadGitIgnore(gitRoot)
	if spec.advanced {
		taskCtx, done, err := s.beginSearchTask(spec.requestID)
		if err != nil {
			// 重复 requestID：在任何遍历 / 扫描 / 缓存访问之前拒绝。
			return nil, err
		}
		defer done()
		// 外部 ctx 与任务 ctx 都要检查：取消可能早于任务注册到达（tombstone 消费后
		// taskCtx 创建即已取消），也可能来自上游 ctx。
		if (ctx != nil && ctx.Err() != nil) || taskCtx.Err() != nil {
			return cancelledAdvancedResult(spec), nil
		}
		res, err := s.advancedSearch(taskCtx, root, spec, time.Now().Add(advancedSearchBudget))
		if err == nil && res != nil && res.Cancelled {
			// 统一取消语义：取消结果不带任何正常数据（Hits / FileList / Counts 全空）。
			return cancelledAdvancedResult(spec), nil
		}
		return res, err
	}
	if spec.privateMask == nil && !spec.fuzzy && os.Getenv("DATALENS_NO_RG") == "" {
		if res, ok := searchWithRipgrep(root, spec); ok {
			if appendWorkspaceNameHits(root, spec, res, time.Now().Add(searchNameBudget)) {
				res.Truncated = true
			}
			applyOutputMode(res, spec)
			applyPagination(res, spec)
			return res, nil
		}
	}
	result, err := s.scanWorkspaceBuiltin(root, spec)
	if err != nil {
		return nil, err
	}
	if appendWorkspaceNameHits(root, spec, result, time.Now().Add(searchNameBudget)) {
		result.Truncated = true
	}
	applyOutputMode(result, spec)
	applyPagination(result, spec)
	return result, nil
}

// ===== 分页与内置扫描 =====
// applyPagination 在 applyOutputMode 之后按 offset/limit 对「最终可见结果」切片。
// content 模式切 Hits；files 切 FileList；count 切 Counts。切片前记录 Total（本次扫描
// 到的命中/项总数），切片后记
// Returned/Offset。Truncated 独立表示扫描未完成。
func applyPagination(result *SearchResult, spec *searchSpec) {
	if result == nil {
		return
	}
	switch spec.outputMode {
	case "files":
		result.Total = len(result.FileList)
		result.FileList = pageSlice(result.FileList, spec.offset, spec.limit)
		result.Returned = len(result.FileList)
	case "count":
		result.Total = len(result.Counts)
		result.Counts = pageSlice(result.Counts, spec.offset, spec.limit)
		result.Returned = len(result.Counts)
	default:
		result.Total = len(result.Hits)
		result.Hits = pageSlice(result.Hits, spec.offset, spec.limit)
		result.Returned = len(result.Hits)
	}
	result.Offset = spec.offset
	// 不改写 Truncated：它表示「扫描被预算/上限截断」，与「还有下一页」是两回事。
	// 后者由前端用 offset+returned<total 推导，避免模型把翻页误判成数据丢失而反复重搜。
}

// pageSlice 泛型切片：起点超界返回空，长度不足返回剩余。
func pageSlice[T any](items []T, offset, limit int) []T {
	if offset >= len(items) || limit <= 0 {
		return items[:0]
	}
	end := offset + limit
	if end > len(items) {
		end = len(items)
	}
	return items[offset:end]
}

// scanWorkspaceBuiltin 纯 Go 扫描兜底路径（无 rg 或 rg 失败时）。
func (s *Searcher) scanWorkspaceBuiltin(root string, spec *searchSpec) (*SearchResult, error) {
	needle := spec.needle
	caseSensitive := spec.caseSensitive
	fuzzy := spec.fuzzy
	maxResults := spec.maxResults
	collectDeadline := time.Now().Add(searchBudget)
	incomplete := false
	srcJobs := make([]searchFileJob, 0, 256)
	artJobs := make([]searchFileJob, 0, 32)
	arcJobs := make([]searchFileJob, 0, 32)
	collectTimedOut, walkErr := walkSearchFiles(walkParams{ctx: context.Background(), root: root, spec: spec, collectDeadline: collectDeadline, incomplete: func() { incomplete = true }, emit: func(job searchFileJob) {
		switch job.tier {
		case tierSource:
			srcJobs = append(srcJobs, job)
		case tierArtifact:
			artJobs = append(artJobs, job)
		default:
			arcJobs = append(arcJobs, job)
		}
	}})
	if walkErr != nil && walkErr != filepath.SkipAll {
		return nil, walkErr
	}
	// 三阶段扫描：源码档先占预算，未被挤满才补产物档，最后才补归档档
	//（被 .gitignore 忽略 / 归档命名 / 深路径）。三趟共享同一个绝对 deadline，
	// 前一趟被截断就不再补——结果已不完整，继续扫只会拖长等待。
	// 内容扫描用独立预算：收集阶段（整树遍历 + 分档）吃的墙钟不再挤压扫描阶段。
	scanDeadline := time.Now().Add(searchBudget)
	srcHits, srcScanned, contentTruncated := scanSearchJobs(srcJobs, spec, scanDeadline, maxResults)
	// 收集阶段被墙钟截断时结果已经不完整，不再补产物/归档档。
	truncated := collectTimedOut || contentTruncated
	sortSearchTier(srcHits, needle, caseSensitive, fuzzy)
	result := &SearchResult{Hits: srcHits, Files: srcScanned}
	if len(result.Hits) < maxResults && !truncated {
		if len(artJobs) > 0 {
			artHits, artScanned, artTrunc := scanSearchJobs(artJobs, spec, scanDeadline, maxResults-len(result.Hits))
			sortSearchTier(artHits, needle, caseSensitive, fuzzy)
			result.Hits = append(result.Hits, artHits...)
			result.Files += artScanned
			truncated = truncated || artTrunc
		}
		if len(result.Hits) < maxResults && !truncated && len(arcJobs) > 0 {
			arcHits, arcScanned, arcTrunc := scanSearchJobs(arcJobs, spec, scanDeadline, maxResults-len(result.Hits))
			sortSearchTier(arcHits, needle, caseSensitive, fuzzy)
			result.Hits = append(result.Hits, arcHits...)
			result.Files += arcScanned
			truncated = truncated || arcTrunc
		}
	} else if len(artJobs) > 0 || len(arcJobs) > 0 {
		result.ArtifactSkipped = true
	}
	result.Truncated = incomplete || truncated || len(result.Hits) >= maxResults
	return result, nil
}

// ===== 并发扫描作业 =====
// scanSearchJobs 并行扫描一组文件，命中按 jobs 顺序回收；到 hitCap 或超预算即截断。
// 每个文件只扫一遍，排序只在 ≤ hitCap 条命中上做。
func scanSearchJobs(jobs []searchFileJob, spec *searchSpec, deadline time.Time, hitCap int) ([]SearchHit, int, bool) {
	if len(jobs) == 0 || hitCap <= 0 {
		return nil, 0, len(jobs) > 0
	}
	workers := runtime.NumCPU()
	if workers > len(jobs) {
		workers = len(jobs)
	}
	if workers > 16 {
		workers = 16
	}
	perFile := make([][]SearchHit, len(jobs))
	var filesScanned int64
	var totalHits int64
	var stop atomic.Bool
	var truncated atomic.Bool
	jobCh := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, 32*1024)
			for idx := range jobCh {
				if stop.Load() {
					continue
				}
				res := scanSearchFile(context.Background(), jobs[idx], spec, deadline, buf)
				if res.scanned {
					atomic.AddInt64(&filesScanned, 1)
				}
				if res.overBudget {
					truncated.Store(true)
					stop.Store(true)
				}
				// Scanner 报错（单行超长）只影响该文件后续内容，不必中止全局扫描，
				// 但结果必须标记为不完整，否则用户会以为"这段代码里没有这个词"。
				if res.truncated {
					truncated.Store(true)
				}
				if len(res.hits) > 0 {
					perFile[idx] = res.hits
					if atomic.AddInt64(&totalHits, int64(len(res.hits))) >= int64(hitCap) {
						truncated.Store(true)
						stop.Store(true)
					}
				}
			}
		}()
	}
	feedStopped := false
	for idx := range jobs {
		if stop.Load() {
			feedStopped = true
			break
		}
		if time.Now().After(deadline) {
			truncated.Store(true)
			feedStopped = true
			break
		}
		jobCh <- idx
	}
	close(jobCh)
	wg.Wait()
	if feedStopped {
		truncated.Store(true)
	}
	hits := make([]SearchHit, 0, min(int(totalHits), hitCap))
merge:
	for idx := range perFile {
		for _, hit := range perFile[idx] {
			if len(hits) >= hitCap {
				truncated.Store(true)
				break merge
			}
			hits = append(hits, hit)
		}
	}
	return hits, int(filesScanned), truncated.Load()
}

// walkParams 是 walkSearchFiles 的参数集合（参数多于 5 个收进结构体）。
type walkParams struct {
	ctx             context.Context
	root            string
	spec            *searchSpec
	collectDeadline time.Time
	incomplete      func()
	emit            func(searchFileJob)
	// recordDir 记录扫描访问过的目录及其 mtime（分页摘要的目录结构指纹，用于检测
	// 新增 / 删除 / 重命名文件；nil = 不记录，旧入口与 rg 路径不受影响）。
	recordDir func(path string, modTimeNano int64)
}

// walkSearchFiles 统一目录过滤、隐私遮罩和分档。只有遍历线程访问 tierCache。
// ctx 取消时立即返回（调用方据 ctx.Err() 区分取消与超时）。
func walkSearchFiles(p walkParams) (bool, error) {
	ctx, root, spec, collectDeadline, incomplete, emit := p.ctx, p.root, p.spec, p.collectDeadline, p.incomplete, p.emit
	recordDir := p.recordDir
	rootInfo, statErr := os.Stat(root)
	rootIsFile := statErr == nil && !rootInfo.IsDir()
	collectTimedOut := false
	walkErr := filepath.WalkDir(root, func(path string, d os.DirEntry, walkErr error) error {
		if ctx != nil && ctx.Err() != nil {
			return filepath.SkipAll
		}
		if walkErr == nil && spec.privateMask != nil && spec.privateMask(path, d) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		// 收集阶段（整树遍历 + 每文件分档）同样吃墙钟预算：.gitignore 是逐文件列举式时
		// 单文件打分可达数百毫秒，不设截止会让「收集」先跑几十分钟，内容扫描的
		// searchBudget 根本没机会生效。超时按已收集的作业继续扫，结果标记为不完整。
		if time.Now().After(collectDeadline) {
			collectTimedOut = true
			return filepath.SkipAll
		}
		if walkErr != nil {
			if path == root {
				return walkErr
			}
			incomplete()
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if path != root {
				rel, relErr := filepath.Rel(root, path)
				// AI 隔离 worktree 副本整棵跳过（按相对路径；从 worktree 内发起的检索不受影响）
				if relErr == nil && SkipPath(rel) {
					return filepath.SkipDir
				}
				// 用户排除表：按名字/路径匹配目录，整棵跳过
				if relErr == nil && spec.ignore.ShouldSkipDir(name, filepath.ToSlash(rel)) {
					return filepath.SkipDir
				}
			}
			if recordDir != nil {
				if dinfo, derr := d.Info(); derr == nil {
					recordDir(path, dinfo.ModTime().UnixNano())
				}
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		nameOnly := searchBinaryExt[strings.ToLower(filepath.Ext(name))]
		if nameOnly && !spec.advanced {
			return nil
		}
		// 用户排除表：按名字/路径匹配单个文件
		if !rootIsFile {
			if r, relErr := filepath.Rel(root, path); relErr == nil && spec.ignore.ShouldSkipFile(name, filepath.ToSlash(r)) {
				return nil
			}
		}
		// 文件根（FileOnly）：唯一 job 的相对路径就是文件名，不参与目录相对路径推导
		rel := name
		if !rootIsFile {
			if r, relErr := filepath.Rel(root, path); relErr == nil {
				rel = r
			}
		}
		// filePattern 下推：不匹配的文件不进扫描队列（前端仍会兜底过滤一次，口径一致）
		if spec.pattern != "" && !globMatchPath(spec.pattern, filepath.ToSlash(rel), name) {
			return nil
		}
		// excludePattern 下推：与 rg 的 `--glob !排除` 同口径（globMatchPath 匹配即整文件跳过）
		if spec.exclude != "" && globMatchPath(spec.exclude, filepath.ToSlash(rel), name) {
			return nil
		}
		oversized, large := false, false
		var size, modTimeNano int64
		if info, err := d.Info(); err != nil {
			incomplete()
			return nil
		} else {
			size, modTimeNano = info.Size(), info.ModTime().UnixNano()
			if info.Size() > searchMaxFileSize {
				if !spec.advanced {
					return nil
				}
				// 高级检索不再因 4 MiB 跳过正文：标记 large 走流式扫描（二进制扩展名仍 nameOnly）。
				large = !nameOnly
			}
		}
		relDir := filepath.Dir(rel)
		if relDir == "." || relDir == "" {
			if rootIsFile {
				relDir = filepath.Base(filepath.Dir(root))
			} else {
				relDir = filepath.Base(root)
			}
		}
		tier, penalty := spec.pathTier(name, rel)
		job := searchFileJob{oversized: oversized, nameOnly: nameOnly, large: large, path: path, name: name, relDir: relDir, tier: tier, penalty: penalty, size: size, modTimeNano: modTimeNano}
		// 用户点名只搜这个文件时不参与分档：即使它在 dist/ 或 .cadt/ 下也按源码档扫
		if rootIsFile && spec.fileOnly {
			job.tier = tierSource
			job.penalty = 0
		}
		emit(job)
		return nil
	})
	return collectTimedOut, walkErr
}
