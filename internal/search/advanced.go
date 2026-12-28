package search

// advanced.go：AI search_text 高级检索编排。
//
// 流程（单次尝试）：目录遍历（ctx 取消 + 30 秒扫描软截止）→ 并发扫描统计每文件命中数
// （超过 4 MiB 的大文件走 stream.go 流式扫描，受独立并发上限约束）→ 统一排序 → 构建
// 不可变摘要 → 仅为当前页生成预览与上下文 → 完整性校验（元数据仍一致）→ 尝试发布缓存
// → 返回结果。
//
// 有界一致性重试：缓存命中读取（校验 → 生成页 → 页后复核）与全新扫描（统计 → 生成页
// → 元数据复核）共享同一份重试预算（最多 2 次尝试：首次 + 一次恢复）。重试期间不重置
// 扫描截止时间、不新建取消登记、不递归调用；整次请求有总预算上限，用户取消始终优先。
// 「结果是否可信」与「是否适合发布缓存」分开判断：容量 / LRU / 已有更新摘要 / 无关根
// 事件导致的发布失败不影响结果完整性；文件内容、命中数、匹配集合或顺序发生变化时必须
// 重试或明确报告不完整，绝不把旧统计与新正文混合当完整结果返回。
//
// 取消：ctx 由 cancel.go 的 requestID 注册表创建，取消返回统一 Cancelled 结果
// （无 Hits / FileList / Counts），绝不解释成零命中，也不发布缓存。

import (
	"context"
	"datalens/internal/appdata"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	advancedSearchBudget = 30 * time.Second
	// advancedMaxAttempts：首次尝试 + 一次恢复尝试（跨缓存路径与全新扫描路径共享）。
	advancedMaxAttempts = 2
	// largeFileWorkers：大文件流式扫描的独立并发上限。
	largeFileWorkers = 2
)

// cancelledAdvancedResult 统一构造「取消」结果：只有 Cancelled 标记，绝不含正常
// Hits / FileList / Counts（三种模式一致）。
func cancelledAdvancedResult(spec *searchSpec) *SearchResult {
	off := 0
	if spec != nil {
		off = spec.offset
	}
	return &SearchResult{Cancelled: true, Offset: off}
}

func ctxCancelled(ctx context.Context) bool { return ctx != nil && ctx.Err() != nil }

// runTestHook 仅在测试设置 testHook 时回调（生产 nil 零开销）。
func (s *Searcher) runTestHook(stage string) {
	if s.testHook != nil {
		s.testHook(stage)
	}
}

// scanAdvancedPage 保留旧测试入口（等价于无缓存 / 无 requestID 的 Searcher）。
func scanAdvancedPage(root string, spec *searchSpec, deadline time.Time) (*SearchResult, error) {
	return (&Searcher{}).advancedSearch(context.Background(), root, spec, deadline)
}

// attemptOutcome 是一次尝试的结论。retry=true 表示结果不可信（摘要失效 / 统计后变化 /
// 页面期间变化），且尚未耗尽重试预算；changed 表示本次尝试消耗了工作区主动失效记录。
type attemptOutcome struct {
	res       *SearchResult
	retry     bool
	changed   bool
	cancelled bool
}

// advancedSearch 高级检索入口：最多两次尝试（首次 + 一次有界恢复）。
func (s *Searcher) advancedSearch(ctx context.Context, root string, spec *searchSpec, deadline time.Time) (*SearchResult, error) {
	if ctxCancelled(ctx) {
		return cancelledAdvancedResult(spec), nil
	}
	// 逻辑请求启动序号：整个请求（含重试）共用，保证较早开始的请求即使重试较晚也不会
	// 覆盖较新成功请求发布的摘要。
	reqSeq := s.scanSeq.Add(1)
	requestStart := time.Now()
	overallDeadline := requestStart.Add(2 * advancedSearchBudget)
	recovered := false
	var last *SearchResult
	for attempt := 0; attempt < advancedMaxAttempts; attempt++ {
		if ctxCancelled(ctx) {
			return cancelledAdvancedResult(spec), nil
		}
		if attempt > 0 {
			if time.Now().After(overallDeadline) {
				break
			}
			s.stats.consistencyRetries.Add(1)
			recovered = true
			// 重建可能过期的派生状态（ignore / .gitignore / 隐私遮罩 / tierCache）。
			if err := s.refreshSpecForRetry(root, spec); err != nil {
				return nil, err
			}
		}
		pageDeadline := func() time.Time {
			d := time.Now().Add(advancedSearchBudget)
			if d.After(overallDeadline) {
				d = overallDeadline
			}
			return d
		}
		out, err := s.advancedAttempt(ctx, root, spec, deadline, pageDeadline, reqSeq)
		if err != nil {
			return nil, err
		}
		if out.cancelled || (out.res != nil && out.res.Cancelled) || ctxCancelled(ctx) {
			return cancelledAdvancedResult(spec), nil
		}
		if out.changed {
			recovered = true
		}
		if out.res != nil {
			last = out.res
		}
		if !out.retry {
			res := out.res
			if res == nil {
				res = &SearchResult{Offset: spec.offset}
			}
			if recovered {
				res.SnapshotChanged = true
			}
			return res, nil
		}
	}
	// 重试预算耗尽 / 持续变化：明确报告不完整，不发布新缓存。
	if ctxCancelled(ctx) {
		return cancelledAdvancedResult(spec), nil
	}
	if last == nil {
		last = &SearchResult{Offset: spec.offset}
	}
	last.Truncated = true
	last.CacheHit = false
	last.pageStale = false
	if last.IncompleteReason == "" {
		last.IncompleteReason = "搜索期间工作区持续变化，结果不完整"
	} else {
		last.IncompleteReason = "搜索期间工作区持续变化，结果不完整（" + last.IncompleteReason + "）"
	}
	if recovered {
		last.SnapshotChanged = true
	}
	return last, nil
}

// refreshSpecForRetry 在一次重试前重新读取可能变化的派生状态：ignore 规则、.gitignore
// 排序规则、隐私遮罩；清空 tierCache。缓存键在尝试内按刷新后的状态重新计算。
func (s *Searcher) refreshSpecForRetry(root string, spec *searchSpec) error {
	if appdata.BlocksTurnReview(root, false) {
		return appdata.ErrPrivateReview
	}
	if !spec.fileOnly {
		spec.privateMask = appdata.TurnReviewScanMask(root)
	} else {
		spec.privateMask = nil
	}
	if spec.includeIgnored {
		spec.ignore = nil
	} else {
		spec.ignore = s.ignoreRules(root)
	}
	gitRoot := root
	if st, err := os.Stat(root); err == nil && !st.IsDir() {
		gitRoot = filepath.Dir(root)
	}
	spec.git = loadGitIgnore(gitRoot)
	spec.tierCache = nil
	return nil
}

// advancedAttempt 执行一次尝试：offset>0 时先走缓存读取与页后复核；未命中 / 失效则
// 全新扫描。缓存读取、文件变化、watcher 失效都可能导致 retry=true（由外层有界重试）。
func (s *Searcher) advancedAttempt(ctx context.Context, root string, spec *searchSpec, scanDeadline time.Time, pageDeadline func() time.Time, reqSeq uint64) (attemptOutcome, error) {
	key := s.searchCacheKey(root, spec)
	cache := s.pageCacheStore()
	if spec.offset > 0 {
		sum, ver, ok := cache.acquire(key, time.Now())
		if ok {
			if ctxCancelled(ctx) {
				return attemptOutcome{cancelled: true}, nil
			}
			// 读取前的整摘要元数据校验（目录指纹 + 已匹配/未匹配文件）。
			valid, cancelled := s.summaryStillValid(ctx, sum)
			if cancelled || ctxCancelled(ctx) {
				return attemptOutcome{cancelled: true}, nil
			}
			if !valid {
				// 只按自己持有的摘要身份丢弃（不误删并发新摘要，也不提升版本）。
				cache.discardIfSame(key, sum)
				return attemptOutcome{retry: true}, nil
			}
			res, err := s.pageFromSummary(ctx, sum, spec, pageDeadline())
			if err != nil {
				return attemptOutcome{}, err
			}
			if res == nil || res.Cancelled || ctxCancelled(ctx) {
				return attemptOutcome{cancelled: true}, nil
			}
			if res.pageStale {
				cache.discardIfSame(key, sum)
				return attemptOutcome{retry: true}, nil
			}
			// 页后一致性确认：生成当前页期间发生 watcher 失效（版本变化）或文件变化
			// （元数据复核），都不得把旧摘要当完整可信结果返回。
			valid2, cancelled2 := s.summaryStillValid(ctx, sum)
			if cancelled2 || ctxCancelled(ctx) {
				return attemptOutcome{cancelled: true}, nil
			}
			versionOK := cache.versionFor(sum.Root) == ver
			if !valid2 || !versionOK {
				if !valid2 {
					cache.discardIfSame(key, sum)
				}
				return attemptOutcome{retry: true}, nil
			}
			if !cache.isCurrent(key, sum, ver) {
				// 摘要身份已被并发请求替换或因 LRU/容量被淘汰：版本未变、元数据复核
				// 仍一致，结果本身可信，但不再宣称 CacheHit，也不伪造 SnapshotChanged。
				res.CacheHit = false
				return attemptOutcome{res: res}, nil
			}
			s.stats.cacheHits.Add(1)
			res.CacheHit = true
			return attemptOutcome{res: res}, nil
		}
		// 缓存未命中：若该查询刚被真实工作区变化主动失效，下一次刷新结果需报告
		// SnapshotChanged；从未缓存 / TTL / LRU 未命中不会留下失效记录。
		changed := cache.takeInvalidated(key, time.Now())
		out, err := s.fullScanAttempt(ctx, root, spec, scanDeadline, pageDeadline(), reqSeq)
		out.changed = out.changed || changed
		return out, err
	}
	return s.fullScanAttempt(ctx, root, spec, scanDeadline, pageDeadline(), reqSeq)
}

// fullScanAttempt 执行一次全新扫描：统计 → 生成当前页 → 完整性验证 → 尝试发布缓存。
func (s *Searcher) fullScanAttempt(ctx context.Context, root string, spec *searchSpec, scanDeadline, pageDeadline time.Time, reqSeq uint64) (attemptOutcome, error) {
	if ctxCancelled(ctx) {
		return attemptOutcome{cancelled: true}, nil
	}
	s.runTestHook("start")
	sumRoot := normalizeCacheRoot(root)
	ver := s.pageCacheStore().versionFor(root)
	key := s.searchCacheKey(root, spec)
	s.stats.walks.Add(1)
	summary := *spec // 计数阶段不关心 context/分页窗口
	summary.context, summary.limit, summary.offset = 0, 0, 0

	collect := &advancedCollector{spec: spec, summary: &summary, ranked: make(map[string]rankedFile), all: make(map[string]fileStamp)}
	workers := min(runtime.NumCPU(), 16)
	jobs := make(chan searchFileJob, workers)
	largeSem := make(chan struct{}, largeFileWorkers)
	var wg sync.WaitGroup
	var cancelled atomic.Bool
	var timedOut atomic.Bool
	env := &scanEnv{ctx: ctx, spec: &summary, deadline: scanDeadline, collect: collect, largeSem: largeSem, cancelled: &cancelled, timedOut: &timedOut, stats: s}
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, 32*1024)
			for {
				var job searchFileJob
				var ok bool
				select {
				case <-ctx.Done():
					return
				case job, ok = <-jobs:
					if !ok {
						return
					}
				}
				env.scanJob(job, buf)
			}
		}()
	}
	incomplete := false
	walkExpired, walkErr := walkSearchFiles(walkParams{
		ctx: ctx, root: root, spec: spec, collectDeadline: scanDeadline,
		incomplete: func() { incomplete = true },
		emit: func(job searchFileJob) {
			select {
			case jobs <- job:
			case <-ctx.Done():
			}
		},
		recordDir: collect.addDir,
	})
	close(jobs)
	wg.Wait()
	if walkErr != nil && walkErr != filepath.SkipAll {
		return attemptOutcome{}, walkErr
	}
	if cancelled.Load() || ctxCancelled(ctx) {
		return attemptOutcome{cancelled: true}, nil
	}
	ranked := collect.buildRanked()
	if ctxCancelled(ctx) {
		return attemptOutcome{cancelled: true}, nil
	}
	sum := &searchSummary{
		Key:              key,
		Root:             sumRoot,
		Created:          time.Now(),
		StartSeq:         reqSeq,
		Ranked:           ranked,
		Unmatched:        collect.unmatchedStamps(),
		Dirs:             collect.dirStamps(),
		FilesScanned:     collect.filesScanned,
		LargeFiles:       collect.largeFiles,
		SkippedFiles:     collect.skippedFiles,
		SkippedRegexLine: collect.skippedLongLines,
		Truncated:        walkExpired || incomplete || timedOut.Load() || collect.skippedFiles > 0 || collect.skippedLongLines > 0,
	}
	sum.Truncated = sum.Truncated || collect.truncated.Load()
	sum.IncompleteReason = incompleteReason(walkExpired || timedOut.Load(), incomplete, collect)
	if !sum.Truncated {
		sum.IncompleteReason = ""
	}
	if pageDeadline.IsZero() {
		pageDeadline = time.Now().Add(advancedSearchBudget)
	}
	s.runTestHook("after-scan")
	result, err := s.pageFromSummary(ctx, sum, spec, pageDeadline)
	if err != nil {
		return attemptOutcome{}, err
	}
	if result == nil || result.Cancelled || ctxCancelled(ctx) {
		return attemptOutcome{cancelled: true}, nil
	}
	result.Files = sum.FilesScanned
	result.Oversized = sum.LargeFiles
	result.SkippedFiles = sum.SkippedFiles
	result.SkippedLines = sum.SkippedRegexLine
	if result.pageStale {
		result.Truncated = true
		if result.IncompleteReason == "" {
			result.IncompleteReason = "当前页重读时文件发生变化，结果不完整"
		}
	}
	if result.pageOverBudget {
		result.Truncated = true
		if result.IncompleteReason == "" {
			result.IncompleteReason = "生成当前页超过 30 秒预算，结果不完整"
		}
	}
	if sum.Truncated {
		result.Truncated = true
		if result.IncompleteReason == "" {
			result.IncompleteReason = sum.IncompleteReason
		}
	}
	// 扫描本身不完整（超时 / 读取失败 / 超长正则行跳过）或页生成超预算：明确不完整，
	// 不做重试（预算已尽 / 原因持久），也不发布缓存。
	if sum.Truncated || result.pageOverBudget {
		return attemptOutcome{res: result}, nil
	}
	if result.pageStale {
		return attemptOutcome{res: result, retry: true}, nil
	}
	// 结果可信度验证：与缓存发布资格解耦——无论容量 / LRU / 已有更新摘要如何，
	// 只要本候选摘要与当前工作区不一致就必须重试或声明不完整。
	s.runTestHook("before-publish")
	valid, cancelled2 := s.summaryStillValid(ctx, sum)
	if cancelled2 || ctxCancelled(ctx) {
		return attemptOutcome{cancelled: true}, nil
	}
	if !valid {
		return attemptOutcome{res: result, retry: true}, nil
	}
	// 结果可信：尽力尝试发布缓存（版本变化 / 较新摘要 / 容量/LRU 拒绝都不影响结果完整性）。
	s.pageCacheStore().putIfVersion(sum, ver, time.Now())
	return attemptOutcome{res: result}, nil
}

func incompleteReason(timedOut, unreadable bool, c *advancedCollector) string {
	switch {
	case c.skippedLongLines > 0:
		return "有 " + strconv.Itoa(c.skippedLongLines) + " 行超长文本（正则不在超长行上执行）被跳过，结果不完整"
	case c.skippedFiles > 0:
		return "有 " + strconv.Itoa(c.skippedFiles) + " 个文件读取失败被跳过，结果不完整"
	case unreadable:
		return "部分目录或文件无法读取，结果不完整"
	case timedOut:
		return "扫描超过 30 秒软截止，结果不完整"
	}
	return ""
}

// scanEnv 是一次完整扫描里 worker 共享的只读/协调状态（避免把 8 个参数逐个传递）。
type scanEnv struct {
	ctx       context.Context
	spec      *searchSpec
	deadline  time.Time
	collect   *advancedCollector
	largeSem  chan struct{}
	cancelled *atomic.Bool
	timedOut  *atomic.Bool
	stats     *Searcher
}

// scanJob 扫描一个文件并把结果计入收集器（worker 体）。
func (e *scanEnv) scanJob(job searchFileJob, buf []byte) {
	var r searchFileResult
	if !job.nameOnly && job.large {
		select {
		case e.largeSem <- struct{}{}:
		case <-e.ctx.Done():
			e.cancelled.Store(true)
			return
		}
		req := streamRequest{checkpoints: true, startLine: 1}
		r = streamSearchFile(e.ctx, job, e.spec, req, e.deadline)
		<-e.largeSem
	} else {
		r = scanSearchFile(e.ctx, job, e.spec, e.deadline, buf)
	}
	e.stats.stats.filesScanned.Add(1)
	if r.cancelled {
		e.cancelled.Store(true)
		return
	}
	if r.overBudget {
		e.timedOut.Store(true)
	}
	e.collect.add(job, r)
}

// advancedCollector 收集并发扫描结果（每文件一条排序记录 + 全量文件元数据 + 目录指纹）。
type advancedCollector struct {
	spec    *searchSpec
	summary *searchSpec
	mu      sync.Mutex
	ranked  map[string]rankedFile
	// all 记录所有扫描过的常规文件的元数据：扫描完成后未进 ranked 的那部分作为
	// 「未命中文件指纹」写入摘要，使「原不匹配文件被改写为匹配」也能让缓存失效。
	all  map[string]fileStamp
	dirs []dirStamp

	filesScanned     int
	largeFiles       int
	skippedFiles     int
	skippedLongLines int
	truncated        atomic.Bool
}

func (c *advancedCollector) addDir(path string, modTimeNano int64) {
	c.mu.Lock()
	c.dirs = append(c.dirs, dirStamp{Path: path, ModTimeNano: modTimeNano})
	c.mu.Unlock()
}

func (c *advancedCollector) dirStamps() []dirStamp {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.dirs
}

func (c *advancedCollector) unmatchedStamps() []fileStamp {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]fileStamp, 0, len(c.all))
	for p, fs := range c.all {
		if _, hit := c.ranked[p]; hit {
			continue
		}
		out = append(out, fs)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

func (c *advancedCollector) add(job searchFileJob, r searchFileResult) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.all[job.path] = fileStamp{Path: job.path, Size: job.size, ModTimeNano: job.modTimeNano}
	if r.truncated {
		c.truncated.Store(true)
		if r.skippedLongLines == 0 {
			c.skippedFiles++
		}
	}
	if r.skippedLongLines > 0 {
		c.skippedLongLines += r.skippedLongLines
	}
	if r.scanned {
		c.filesScanned++
	}
	if job.large && !job.nameOnly {
		c.largeFiles++
	}
	entry := rankedFile{
		Path: job.path, Name: job.name, Dir: job.relDir, Tier: job.tier, Penalty: job.penalty,
		Count: r.count, Large: job.large && !job.nameOnly, Size: job.size, ModTimeNano: job.modTimeNano,
		Checkpoints: r.checkpoints,
	}
	if r.count > 0 {
		entry.NameHit = nameHitOf(job.name, c.spec)
		c.ranked[job.path] = entry
		return
	}
	if r.truncated || r.cancelled || job.nameOnly {
		// nameOnly（二进制扩展名）不读正文，按名命中兜底；读取失败的文件不生成文件名命中。
		if job.nameOnly {
			if hit, ok := buildSearchNameHit(job.path, job.name, job.relDir, job.tier, job.penalty, c.spec); ok {
				entry.NameOnly = true
				entry.NameHit = hit.nameHit
				entry.NameExact = hit.nameExact
				entry.FuzzySplit = hit.fuzzySplit
				c.ranked[job.path] = entry
			}
		}
		return
	}
	if hit, ok := buildSearchNameHit(job.path, job.name, job.relDir, job.tier, job.penalty, c.spec); ok {
		entry.NameOnly = true
		entry.NameHit = hit.nameHit
		entry.NameExact = hit.nameExact
		entry.FuzzySplit = hit.fuzzySplit
		c.ranked[job.path] = entry
	}
}

// buildRanked 把收集到的记录排序成最终摘要顺序（与 sortHitsByTier 同键）。
func (c *advancedCollector) buildRanked() []rankedFile {
	out := make([]rankedFile, 0, len(c.ranked))
	for _, e := range c.ranked {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Tier != b.Tier {
			return a.Tier < b.Tier
		}
		if a.NameExact != b.NameExact {
			return a.NameExact
		}
		if a.NameHit != b.NameHit {
			return a.NameHit
		}
		if a.Penalty != b.Penalty {
			return a.Penalty < b.Penalty
		}
		return !a.NameOnly && b.NameOnly
	})
	return out
}

// pageFromSummary 由不可变摘要生成当前页（只为当前页需要的命中重读文件）。
func (s *Searcher) pageFromSummary(ctx context.Context, sum *searchSummary, spec *searchSpec, deadline time.Time) (*SearchResult, error) {
	if ctxCancelled(ctx) {
		return cancelledAdvancedResult(spec), nil
	}
	s.runTestHook("page-start")
	result := &SearchResult{
		Offset: spec.offset, Truncated: sum.Truncated, IncompleteReason: sum.IncompleteReason,
		Files: sum.FilesScanned, Oversized: sum.LargeFiles,
		SkippedFiles: sum.SkippedFiles, SkippedLines: sum.SkippedRegexLine,
	}
	if spec.outputMode != "content" {
		for i := range sum.Ranked {
			if i%256 == 0 && ctxCancelled(ctx) {
				return cancelledAdvancedResult(spec), nil
			}
			rf := &sum.Ranked[i]
			if spec.outputMode == "files" {
				result.FileList = append(result.FileList, rf.Path)
			} else {
				// count 模式：文件名兜底命中（仅名字命中、无正文命中）计数为 0，与旧口径一致。
				result.Counts = append(result.Counts, FileCount{Path: rf.Path, Count: rf.Count})
			}
		}
		if ctxCancelled(ctx) {
			return cancelledAdvancedResult(spec), nil
		}
		applyPagination(result, spec)
		return result, nil
	}
	reader := &pageReader{ctx: ctx, spec: spec, deadline: deadline, buf: make([]byte, 32*1024), stats: s}
	for i := range sum.Ranked {
		if ctxCancelled(ctx) {
			return cancelledAdvancedResult(spec), nil
		}
		rf := &sum.Ranked[i]
		n := rf.Count
		if n < 1 {
			n = 1
		}
		skip := max(0, spec.offset-result.Total)
		take := min(n-skip, spec.limit-len(result.Hits))
		result.Total += n
		if take <= 0 {
			continue
		}
		if rf.NameOnly {
			if hit, ok := buildSearchNameHit(rf.Path, rf.Name, rf.Dir, rf.Tier, rf.Penalty, spec); ok {
				result.Hits = append(result.Hits, hit)
			}
			continue
		}
		r := reader.read(rf, skip, take)
		if r.cancelled {
			return cancelledAdvancedResult(spec), nil
		}
		if r.overBudget {
			result.pageOverBudget = true
		}
		if r.skippedLongLines > 0 {
			result.SkippedLines += r.skippedLongLines
			result.pageStale = true
		}
		if r.truncated || len(r.hits) != take {
			result.pageStale = true
		}
		result.Hits = append(result.Hits, r.hits...)
	}
	if ctxCancelled(ctx) {
		return cancelledAdvancedResult(spec), nil
	}
	if result.pageStale {
		result.Truncated = true
		if result.IncompleteReason == "" {
			result.IncompleteReason = "当前页重读时文件发生变化或读取中断，结果不完整"
		}
	}
	if result.pageOverBudget {
		result.Truncated = true
		if result.IncompleteReason == "" {
			result.IncompleteReason = "生成当前页超过 30 秒预算，结果不完整"
		}
	}
	result.Returned = len(result.Hits)
	return result, nil
}

// pageReader 是「由摘要生成当前页」阶段的共享上下文。
type pageReader struct {
	ctx      context.Context
	spec     *searchSpec
	deadline time.Time
	buf      []byte
	stats    *Searcher
}

// read 重读一个大文件/小文件并抽取 [skip, skip+take) 范围内的当前页命中。
func (p *pageReader) read(rf *rankedFile, skip, take int) searchFileResult {
	if ctxCancelled(p.ctx) {
		return searchFileResult{cancelled: true}
	}
	p.stats.stats.pageFilesRead.Add(1)
	// 重新读取前仍要满足当前访问边界：隐私目录（ai-turn-review）永远不读。
	if appdata.BlocksTurnReview(rf.Path, false) {
		return searchFileResult{truncated: true}
	}
	page := *p.spec
	page.offset, page.limit = skip, take
	job := searchFileJob{path: rf.Path, name: rf.Name, relDir: rf.Dir, tier: rf.Tier, penalty: rf.Penalty, large: rf.Large, size: rf.Size, modTimeNano: rf.ModTimeNano}
	if !rf.Large {
		return scanSearchFile(p.ctx, job, &page, p.deadline, p.buf)
	}
	req := streamRequest{page: true, localSkip: skip, limit: take, context: p.spec.context, startLine: 1}
	if cp, ok := pickCheckpoint(rf.Checkpoints, skip); ok {
		if p.spec.context > 0 && cp.CtxLine > 0 {
			// 带 context 的恢复点：从检查点之前最多 3 行的位置开始，保证 Before 完整。
			req.startOffset = cp.CtxOffset
			req.startLine = cp.CtxLine
			req.startHit = cp.CtxHitOrdinal
			req.localSkip = skip - cp.CtxHitOrdinal
		} else {
			req.startOffset = cp.ByteOffset
			req.startLine = cp.Line
			req.startHit = cp.HitOrdinal
			req.localSkip = skip - cp.HitOrdinal
		}
	}
	return streamSearchFile(p.ctx, job, &page, req, p.deadline)
}

// pickCheckpoint 选「命中序号 ≤ skip 的最后一个检查点」作为续扫起点。
func pickCheckpoint(cps []fileCheckpoint, skip int) (fileCheckpoint, bool) {
	if skip <= 0 || len(cps) == 0 {
		return fileCheckpoint{}, false
	}
	best := fileCheckpoint{}
	found := false
	for _, cp := range cps {
		if cp.HitOrdinal <= skip && (!found || cp.HitOrdinal > best.HitOrdinal) {
			best, found = cp, true
		}
	}
	return best, found
}

// utf8PrefixLen 返回 s 的不超过 limit 的最长**完整 UTF-8 前缀**长度。
func utf8PrefixLen(s string, limit int) int {
	if limit <= 0 {
		return 0
	}
	if limit > len(s) {
		limit = len(s)
	}
	i := 0
	for i < limit {
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			// 原输入中的非法字节或尾部不完整序列：原样保留 1 字节，不替换成 U+FFFD。
			i++
			continue
		}
		if i+size > limit {
			break
		}
		i += size
	}
	return i
}

// searchPreviewBytes 在跨进程序列化前限制预览长度（UTF-8 边界安全）。
func searchPreviewBytes(text string, limit int) int {
	if len(text) <= limit {
		return len(text)
	}
	return utf8PrefixLen(text, limit)
}

func searchContextPreview(text string) string {
	if len(text) <= 800 {
		return text
	}
	return text[:utf8PrefixLen(text, 800)] + "…"
}
