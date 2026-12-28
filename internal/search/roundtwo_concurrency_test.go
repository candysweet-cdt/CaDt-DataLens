package search

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func r2simple(t *testing.T) (string, *Searcher) {
	t.Helper()
	dir := t.TempDir()
	s := &Searcher{}
	for _, n := range []string{"a", "b", "c"} {
		writeSearchFile(t, filepath.Join(dir, n+".go"), "hit\n")
	}
	return dir, s
}

// ---- 缓存读取 ----

func TestCacheInvalidatedAfterValidation(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	if first := r2query(t, s, dir, 0); first.Total != 3 {
		t.Fatalf("seed: %+v", first)
	}
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "page-start" {
			return
		}
		fired = true
		// 校验已通过、生成当前页期间：文件变化（无 watcher 通知）→ 页后复核必须发现
		writeSearchFile(t, filepath.Join(dir, "b.go"), "hit\nhit\n")
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 1)
	if !fired || res.Cancelled || res.Truncated {
		t.Fatalf("expected refreshed complete result: %+v", res)
	}
	if res.Total != 4 || len(res.Hits) != 1 || res.Hits[0].Name != "b.go" {
		t.Fatalf("stale summary returned after validation: %+v", res)
	}
	if res.CacheHit {
		t.Error("refreshed result after invalidation must not report CacheHit")
	}
	if !res.SnapshotChanged {
		t.Error("refreshed result must report SnapshotChanged")
	}
}

func TestCacheReplacedDuringPageRead(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	if first := r2query(t, s, dir, 0); first.Total != 3 {
		t.Fatalf("seed: %+v", first)
	}
	fired := false
	var newerErr error
	s.testHook = func(stage string) {
		if fired || stage != "page-start" {
			return
		}
		fired = true
		writeSearchFile(t, filepath.Join(dir, "c.go"), "hit\nhit\n")
		// 并发新请求先发布新摘要（替换旧条目）
		r, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1})
		newerErr = err
		if err != nil || r == nil || r.Total != 4 {
			t.Errorf("newer search: %+v err=%v", r, err)
		}
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 1)
	if !fired {
		t.Fatal("hook not fired")
	}
	if newerErr != nil {
		t.Fatal(newerErr)
	}
	if res.Cancelled || res.Truncated || res.Total != 4 || len(res.Hits) != 1 || res.Hits[0].Name != "b.go" {
		t.Fatalf("old page read must not return stale result: %+v", res)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatalf("newer cache entry must survive: %d", s.pageCacheStore().entryCount())
	}
	if !res.SnapshotChanged {
		t.Error("refreshed result must report SnapshotChanged")
	}
}

func TestCacheFilesModeInvalidatedDuringPage(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	if first := r2query(t, s, dir, 0); first.Total != 3 {
		t.Fatalf("seed: %+v", first)
	}
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "page-start" {
			return
		}
		fired = true
		_ = os.Remove(filepath.Join(dir, "a.go"))
		InvalidateWorkspaceCache(s, dir)
	}
	defer func() { s.testHook = nil }()
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "files", Offset: 1, Limit: 1})
	if err != nil || res == nil || res.Cancelled || res.Truncated {
		t.Fatalf("files page: %+v err=%v", res, err)
	}
	if res.Total != 2 || len(res.FileList) != 1 || filepath.Base(res.FileList[0]) != "c.go" {
		t.Fatalf("files mode stale after page-start invalidation: %+v", res)
	}
	if res.CacheHit || !res.SnapshotChanged {
		t.Fatalf("cacheHit=%v snapshotChanged=%v", res.CacheHit, res.SnapshotChanged)
	}
}

func TestCacheCountModeInvalidatedDuringPage(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	if first := r2query(t, s, dir, 0); first.Total != 3 {
		t.Fatalf("seed: %+v", first)
	}
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "page-start" {
			return
		}
		fired = true
		_ = os.Remove(filepath.Join(dir, "a.go"))
		InvalidateWorkspaceCache(s, dir)
	}
	defer func() { s.testHook = nil }()
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "count", Offset: 1, Limit: 1})
	if err != nil || res == nil || res.Cancelled || res.Truncated {
		t.Fatalf("count page: %+v err=%v", res, err)
	}
	if res.Total != 2 || len(res.Counts) != 1 || filepath.Base(res.Counts[0].Path) != "c.go" || res.Counts[0].Count != 1 {
		t.Fatalf("count mode stale after page-start invalidation: %+v", res)
	}
	if res.CacheHit || !res.SnapshotChanged {
		t.Fatalf("cacheHit=%v snapshotChanged=%v", res.CacheHit, res.SnapshotChanged)
	}
}

func TestCacheUnrelatedWorkspaceInvalidation(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dirA, dirB := t.TempDir(), t.TempDir()
	s := &Searcher{}
	for _, dir := range []string{dirA, dirB} {
		for _, n := range []string{"a", "b", "c"} {
			writeSearchFile(t, filepath.Join(dir, n+".go"), "hit\n")
		}
		if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
			t.Fatal(err)
		}
	}
	verA := s.pageCacheStore().versionFor(dirA)
	InvalidateWorkspaceCache(s, dirB)
	if s.pageCacheStore().versionFor(dirA) != verA {
		t.Fatal("unrelated workspace invalidation bumped root A version")
	}
	resA, err := s.SearchWorkspaceAdvanced(dirA, "hit", SearchOptions{Offset: 1, Limit: 1})
	if err != nil || resA.Cancelled || !resA.CacheHit || resA.SnapshotChanged || resA.Total != 3 {
		t.Fatalf("unrelated invalidation damaged root A cache: %+v err=%v", resA, err)
	}
	resB, err := s.SearchWorkspaceAdvanced(dirB, "hit", SearchOptions{Offset: 1, Limit: 1})
	if err != nil || resB.Cancelled || resB.CacheHit || !resB.SnapshotChanged || resB.Total != 3 {
		t.Fatalf("root B should refresh with snapshot changed: %+v err=%v", resB, err)
	}
}

func TestCacheCancelledDuringConsistencyRetry(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	if first := r2query(t, s, dir, 0); first.Total != 3 {
		t.Fatalf("seed: %+v", first)
	}
	writeSearchFile(t, filepath.Join(dir, "b.go"), "hit\nhit\n")
	const id = "req-retry-cancel"
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "start" {
			return
		}
		fired = true
		s.CancelSearch(id)
	}
	defer func() { s.testHook = nil }()
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 1, RequestID: id})
	if err != nil {
		t.Fatal(err)
	}
	if !fired {
		t.Fatal("consistency retry did not start")
	}
	if !res.Cancelled || len(res.Hits) != 0 || len(res.FileList) != 0 || len(res.Counts) != 0 {
		t.Fatalf("cancel during retry must return cancelled: %+v", res)
	}
	if s.activeTaskCount() != 0 {
		t.Fatalf("task registry not cleaned: %d", s.activeTaskCount())
	}
}

// ---- 结果发布与可信度 ----

func TestScanMutationAfterCount(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "after-scan" {
			return
		}
		fired = true
		writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\nhit\n")
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 0)
	if !fired || res.Cancelled || res.Truncated {
		t.Fatalf("expected refreshed complete: %+v", res)
	}
	if res.Total != 4 || len(res.Hits) != 1 {
		t.Fatalf("mixed total/page after scan mutation: %+v", res)
	}
	if !res.SnapshotChanged || res.CacheHit {
		t.Fatalf("snapshotChanged=%v cacheHit=%v", res.SnapshotChanged, res.CacheHit)
	}
}

func TestScanMutationBeforePublish(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "before-publish" {
			return
		}
		fired = true
		writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\nhit\n")
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 0)
	if !fired || res.Cancelled {
		t.Fatalf("hook/cancel: %+v", res)
	}
	if !res.Truncated && res.Total != 4 {
		t.Fatalf("before-publish mutation must refresh or mark incomplete: %+v", res)
	}
	if res.Truncated && res.IncompleteReason == "" {
		t.Fatal("incomplete result must carry a reason")
	}
}

func TestScanMutationWithSamePageHitCount(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "after-scan" {
			return
		}
		fired = true
		// 命中数不变（仍 1 条）但内容变化：预览/统计不能新旧混合
		writeSearchFile(t, filepath.Join(dir, "a.go"), "hit plus more words\n")
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 0)
	if res.Cancelled || res.Truncated {
		t.Fatalf("expected refreshed complete: %+v", res)
	}
	if res.Total != 3 || len(res.Hits) != 1 || !strings.Contains(res.Hits[0].Preview, "plus") {
		t.Fatalf("same-hit-count content mutation produced mixed result: %+v", res.Hits)
	}
	if !res.SnapshotChanged {
		t.Error("refreshed result must report SnapshotChanged")
	}
}

func TestScanMutationChangesTotal(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "before-publish" {
			return
		}
		fired = true
		writeSearchFile(t, filepath.Join(dir, "c.go"), "hit\nhit\nhit\n")
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 0)
	if !fired || res.Cancelled {
		t.Fatalf("hook/cancel: %+v", res)
	}
	if !res.Truncated && res.Total != 5 {
		t.Fatalf("total mutation: %+v", res)
	}
	if res.Truncated && res.IncompleteReason == "" {
		t.Fatal("incomplete result must carry a reason")
	}
}

// 重扫后匹配变成 0 条（原命中的文件全部被改写为不命中）：统计与正文一致，不误报不存在。
func TestScanMutationToZeroOnRetry(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "after-scan" {
			return
		}
		fired = true
		for _, n := range []string{"a", "b", "c"} {
			writeSearchFile(t, filepath.Join(dir, n+".go"), "nothing here\n")
		}
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 0)
	if !fired || res.Cancelled || res.Truncated {
		t.Fatalf("expected refreshed complete result: %+v", res)
	}
	if res.Total != 0 || len(res.Hits) != 0 {
		t.Fatalf("retry should observe zero matches, got %+v", res)
	}
	if !res.SnapshotChanged {
		t.Error("refreshed result must report SnapshotChanged")
	}
}

func TestScanUnstableWorkspaceBoundedRetry(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	calls := 0
	s.testHook = func(stage string) {
		if stage != "after-scan" {
			return
		}
		calls++
		writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n"+strings.Repeat("x", calls))
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 0)
	if calls != advancedMaxAttempts {
		t.Fatalf("retry not bounded: after-scan calls=%d want=%d", calls, advancedMaxAttempts)
	}
	if !res.Truncated || res.IncompleteReason == "" || res.CacheHit {
		t.Fatalf("持续变化必须明确不完整且不发布缓存：%+v", res)
	}
	if !res.SnapshotChanged {
		t.Error("持续变化结果应报告 SnapshotChanged")
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatalf("持续变化不得发布缓存：%d", s.pageCacheStore().entryCount())
	}
	if s.statsSnapshot()["consistencyRetries"] != 1 {
		t.Fatalf("consistencyRetries=%d want 1", s.statsSnapshot()["consistencyRetries"])
	}
}

func TestScanCacheBudgetRejectedStillValidResult(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	fired := false
	s.testHook = func(stage string) {
		if fired || stage != "before-publish" {
			return
		}
		fired = true
		// 仅通知失效（版本变化），文件本身未变：结果仍可信，但发布资格被版本校验拒绝。
		InvalidateWorkspaceCache(s, dir)
	}
	defer func() { s.testHook = nil }()
	res := r2query(t, s, dir, 0)
	if res.Cancelled || res.Truncated || res.Total != 3 || len(res.Hits) != 1 {
		t.Fatalf("缓存发布被拒绝不应把有效结果标成不完整：%+v", res)
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatalf("版本变化后不应发布缓存：%d", s.pageCacheStore().entryCount())
	}
}

// ---- 请求隔离 ----

func TestOlderCandidateCannotDeleteNewerCache(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	fired := false
	s.testHook = func(stage string) {
		if stage == "after-scan" && !fired {
			fired = true
			close(entered)
			<-release
		}
	}
	defer func() { s.testHook = nil }()
	doneA := make(chan *SearchResult, 1)
	go func() {
		r, _ := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "old-a"})
		doneA <- r
	}()
	<-entered
	newer, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1})
	if err != nil || newer.Cancelled || newer.Total != 3 {
		t.Fatalf("newer: %+v err=%v", newer, err)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatalf("newer publish failed: %d", s.pageCacheStore().entryCount())
	}
	close(release)
	old := <-doneA
	if old == nil || old.Cancelled || old.Truncated {
		t.Fatalf("older scan result: %+v", old)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatal("older scan deleted newer cache")
	}
	page := r2query(t, s, dir, 1)
	if !page.CacheHit || page.Total != 3 {
		t.Fatalf("newer valid cache should remain usable: %+v", page)
	}
}

func TestOlderInvalidationCannotBumpUnrelatedVersion(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dirA, dirB := t.TempDir(), t.TempDir()
	s := &Searcher{}
	for _, dir := range []string{dirA, dirB} {
		writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
		if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
			t.Fatal(err)
		}
	}
	before := s.pageCacheStore().versionFor(dirA)
	InvalidateWorkspaceCache(s, dirB)
	if got := s.pageCacheStore().versionFor(dirA); got != before {
		t.Fatalf("unrelated invalidation changed version: %+v -> %+v", before, got)
	}
	res, err := s.SearchWorkspaceAdvanced(dirA, "hit", SearchOptions{Offset: 1, Limit: 1})
	if err != nil || res.Cancelled || res.Truncated || !res.CacheHit || res.SnapshotChanged || res.Total != 1 {
		t.Fatalf("root A cache should be unaffected: %+v err=%v", res, err)
	}
}

func TestOlderRetryCannotReplaceNewerSnapshot(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	fired := false
	s.testHook = func(stage string) {
		if stage == "after-scan" && !fired {
			fired = true
			close(entered)
			<-release
		}
	}
	defer func() { s.testHook = nil }()
	doneA := make(chan *SearchResult, 1)
	go func() {
		r, _ := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "old-retry"})
		doneA <- r
	}()
	<-entered
	writeSearchFile(t, filepath.Join(dir, "c.go"), "hit\nhit\n")
	newer := r2query(t, s, dir, 0)
	if newer.Cancelled || newer.Truncated || newer.Total != 4 {
		t.Fatalf("newer: %+v", newer)
	}
	close(release)
	old := <-doneA
	if old == nil || old.Cancelled {
		t.Fatalf("older result: %+v", old)
	}
	c := s.pageCacheStore()
	c.mu.Lock()
	var seq uint64
	var total int
	for _, e := range c.entries {
		seq = e.summary.StartSeq
		total = e.summary.rankedTotal()
	}
	c.mu.Unlock()
	if seq != 2 || total != 4 {
		t.Fatalf("older retry replaced newer snapshot: startSeq=%d total=%d", seq, total)
	}
	if !old.SnapshotChanged {
		t.Error("older retried result should report SnapshotChanged")
	}
}

func TestCancelledOldRequestPreservesNewerCache(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	fired := false
	s.testHook = func(stage string) {
		if stage == "after-scan" && !fired {
			fired = true
			close(entered)
			<-release
		}
	}
	defer func() { s.testHook = nil }()
	doneA := make(chan *SearchResult, 1)
	go func() {
		r, _ := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "old-cancel"})
		doneA <- r
	}()
	<-entered
	newer, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1})
	if err != nil || newer.Cancelled || newer.Total != 3 {
		t.Fatalf("newer: %+v err=%v", newer, err)
	}
	if !s.CancelSearch("old-cancel") {
		t.Fatal("old request should be cancellable")
	}
	close(release)
	old := <-doneA
	if old == nil || !old.Cancelled {
		t.Fatalf("old should be cancelled: %+v", old)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatal("cancelled old request deleted newer cache")
	}
	page := r2query(t, s, dir, 1)
	if !page.CacheHit || page.Cancelled || page.Total != 3 {
		t.Fatalf("newer cache should remain usable: %+v", page)
	}
}

// ---- 快照提示 ----

func TestWatcherInvalidationReportsSnapshotChanged(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	if first := r2query(t, s, dir, 0); first.Total != 3 {
		t.Fatalf("seed: %+v", first)
	}
	InvalidateWorkspaceCache(s, dir)
	res := r2query(t, s, dir, 1)
	if res.Cancelled || res.Truncated || res.CacheHit || !res.SnapshotChanged || res.Total != 3 {
		t.Fatalf("watcher invalidation must report SnapshotChanged: %+v", res)
	}
}

func TestWatcherInvalidationDifferentQuery(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	if first := r2query(t, s, dir, 0); first.Total != 3 {
		t.Fatalf("seed: %+v", first)
	}
	InvalidateWorkspaceCache(s, dir)
	res, err := s.SearchWorkspaceAdvanced(dir, "other-keyword", SearchOptions{Offset: 1, Limit: 1})
	if err != nil || res == nil || res.Cancelled {
		t.Fatalf("other query: %+v err=%v", res, err)
	}
	if res.SnapshotChanged {
		t.Fatalf("different query must not inherit invalidation record: %+v", res)
	}
}

func TestWatcherInvalidationOffsetZero(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	if first := r2query(t, s, dir, 0); first.Total != 3 {
		t.Fatalf("seed: %+v", first)
	}
	InvalidateWorkspaceCache(s, dir)
	fresh := r2query(t, s, dir, 0)
	if fresh.Cancelled || fresh.Truncated || fresh.Total != 3 {
		t.Fatalf("offset=0 fresh: %+v", fresh)
	}
	if fresh.SnapshotChanged {
		t.Fatal("offset=0 主动新搜索不应反复提示旧失效")
	}
	next := r2query(t, s, dir, 1)
	if next.Cancelled || next.Truncated || next.Total != 3 {
		t.Fatalf("next page: %+v", next)
	}
	if !next.CacheHit || next.SnapshotChanged {
		t.Fatalf("new fresh summary should be reused without stale snapshot flag: %+v", next)
	}
}

func TestNeverCachedQueryDoesNotReportChanged(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir, s := r2simple(t)
	res := r2query(t, s, dir, 1) // 首次直接非零 offset：从未有历史摘要
	if res.Cancelled || res.Truncated || res.Total != 3 {
		t.Fatalf("first page: %+v", res)
	}
	if res.SnapshotChanged {
		t.Fatal("从未缓存的查询不能伪造 snapshotChanged")
	}
}

func TestSnapshotInvalidationRecordsBounded(t *testing.T) {
	c := newPageCache()
	now := time.Now()
	c.mu.Lock()
	for i := 0; i < searchInvalidatedMaxEntries*3; i++ {
		c.markInvalidatedLocked(fmt.Sprintf("k%d", i), now)
	}
	n := len(c.invalidated)
	c.mu.Unlock()
	if n > searchInvalidatedMaxEntries {
		t.Fatalf("invalidation records unbounded: %d > %d", n, searchInvalidatedMaxEntries)
	}
}

func TestSnapshotInvalidationRecordsExpire(t *testing.T) {
	c := newPageCache()
	now := time.Now()
	c.mu.Lock()
	c.markInvalidatedLocked("k-expire", now)
	c.mu.Unlock()
	if !c.takeInvalidated("k-expire", now.Add(searchCacheTTL/2)) {
		t.Fatal("record should exist within TTL")
	}
	// 一次性消耗后不再命中
	if c.takeInvalidated("k-expire", now.Add(searchCacheTTL/2)) {
		t.Fatal("record should be consumed once")
	}
	c.mu.Lock()
	c.markInvalidatedLocked("k-expire2", now)
	c.mu.Unlock()
	if c.takeInvalidated("k-expire2", now.Add(searchCacheTTL+time.Second)) {
		t.Fatal("expired invalidation record must not report change")
	}
	if c.invalidatedCount(now.Add(searchCacheTTL+time.Second)) != 0 {
		t.Fatal("expired record should be purged")
	}
}
