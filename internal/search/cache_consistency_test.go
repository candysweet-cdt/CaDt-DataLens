package search

import (
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestCachePreviousPageFileDeleted(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	for _, n := range []string{"a", "b", "c"} {
		writeSearchFile(t, filepath.Join(dir, n+".go"), "hit\n")
	}
	s := &Searcher{}
	first, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1})
	if err != nil || first.Total != 3 {
		t.Fatalf("first: %+v err=%v", first, err)
	}
	if err := os.Remove(filepath.Join(dir, "a.go")); err != nil {
		t.Fatal(err)
	}
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || !page.SnapshotChanged || page.Total != 2 || len(page.Hits) != 1 || page.Hits[0].Name != "c.go" {
		t.Fatalf("delete previous page file: %+v", page)
	}
}

func TestCachePreviousPageHitCountChanged(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\nhit\nhit\n")
	writeSearchFile(t, filepath.Join(dir, "b.go"), "hit\n")
	s := &Searcher{}
	first, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1})
	if err != nil || first.Total != 4 || first.Hits[0].Name != "a.go" {
		t.Fatalf("first: %+v err=%v", first, err)
	}
	// 前一页文件命中数变化（3 → 1）：后续分页偏移必须重算
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || !page.SnapshotChanged || page.Total != 2 || len(page.Hits) != 1 || page.Hits[0].Name != "b.go" {
		t.Fatalf("hit count changed: %+v", page)
	}
}

func TestCacheNameOnlyFileDeleted(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
	// 二进制扩展名：只按文件名命中（NameOnly）。
	writeSearchFile(t, filepath.Join(dir, "hit.pdf"), "\x00\x01binary")
	s := &Searcher{}
	first, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10})
	if err != nil || first.Total != 2 {
		t.Fatalf("first: %+v err=%v", first, err)
	}
	if err := os.Remove(filepath.Join(dir, "hit.pdf")); err != nil {
		t.Fatal(err)
	}
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || !page.SnapshotChanged || page.Total != 1 || len(page.Hits) != 0 {
		t.Fatalf("NameOnly 文件被删后摘要仍失效失败：%+v", page)
	}
}

func TestCacheNewMatchingFile(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	writeSearchFile(t, filepath.Join(dir, "b.go"), "hit\n")
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || !page.SnapshotChanged || page.Total != 2 || len(page.Hits) != 1 || page.Hits[0].Name != "b.go" {
		t.Fatalf("新增匹配文件未被感知：%+v", page)
	}
}

func TestCachePreviouslyUnmatchedFileChanged(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
	writeSearchFile(t, filepath.Join(dir, "b.go"), "nothing here\n")
	s := &Searcher{}
	first, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1})
	if err != nil || first.Total != 1 {
		t.Fatalf("first: %+v err=%v", first, err)
	}
	// 原本不匹配的文件改成匹配文件（大小 / mtime 变化）→ 摘要失效
	writeSearchFile(t, filepath.Join(dir, "b.go"), "hit\n")
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || !page.SnapshotChanged || page.Total != 2 || len(page.Hits) != 1 || page.Hits[0].Name != "b.go" {
		t.Fatalf("原不匹配文件改写后未失效：%+v", page)
	}
}

func TestCacheFileRenamed(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
	writeSearchFile(t, filepath.Join(dir, "b.go"), "hit\n")
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "b.go"), filepath.Join(dir, "c.go")); err != nil {
		t.Fatal(err)
	}
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || !page.SnapshotChanged || page.Total != 2 || len(page.Hits) != 1 || page.Hits[0].Name != "c.go" {
		t.Fatalf("文件重命名后未失效：%+v", page)
	}
}

func TestCacheGenerationChangedDuringScan(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
	writeSearchFile(t, filepath.Join(dir, "b.go"), "hit\n")
	s := &Searcher{}
	entered := make(chan struct{})
	release := make(chan struct{})
	var once atomic.Bool
	s.testHook = func(stage string) {
		if stage == "after-scan" && once.CompareAndSwap(false, true) {
			close(entered)
			<-release
		}
	}
	done := make(chan *SearchResult, 1)
	go func() {
		r, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "req-gen"})
		if err != nil {
			t.Errorf("search err: %v", err)
		}
		done <- r
	}()
	<-entered
	// 扫描期间工作区版本变化（宿主文件事件 / 工作区关闭）：本次扫描不得发布缓存。
	InvalidateWorkspaceCache(s, dir)
	close(release)
	res := <-done
	if res == nil || res.Cancelled {
		t.Fatalf("普通失效不应把搜索变成取消：%+v", res)
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatalf("扫描期间 generation 变化后仍发布了缓存：%d 条", s.pageCacheStore().entryCount())
	}
}

func TestCacheOlderScanCannotOverwriteNewer(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
	writeSearchFile(t, filepath.Join(dir, "b.go"), "hit\n")
	s := &Searcher{}
	entered := make(chan struct{})
	release := make(chan struct{})
	var firstHook atomic.Bool
	s.testHook = func(stage string) {
		if stage == "after-scan" && firstHook.CompareAndSwap(false, true) {
			close(entered)
			<-release
		}
	}
	doneA := make(chan *SearchResult, 1)
	go func() {
		r, _ := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "req-old"})
		doneA <- r
	}()
	<-entered // A 已完成扫描，停在发布前
	// B 后启动并完整发布（StartSeq 更大）
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 1}); err != nil {
		t.Fatal(err)
	}
	close(release)
	<-doneA
	spec, err := newSearchSpec("hit", SearchOptions{Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	key := s.searchCacheKey(dir, spec)
	c := s.pageCacheStore()
	c.mu.Lock()
	var seq uint64
	if e := c.entries[key]; e != nil {
		seq = e.summary.StartSeq
	}
	c.mu.Unlock()
	if seq == 0 {
		t.Fatal("较新的成功扫描没有留下缓存")
	}
	if seq != 2 {
		t.Fatalf("较早开始的扫描覆盖了较新摘要：StartSeq=%d，期望 2", seq)
	}
}

func TestCacheStaleInvalidationCannotDeleteNewEntry(t *testing.T) {
	c := newPageCache()
	now := time.Now()
	old := &searchSummary{Key: "k", StartSeq: 1, Created: now, Ranked: []rankedFile{{Path: "old", Count: 1}}}
	newer := &searchSummary{Key: "k", StartSeq: 2, Created: now.Add(time.Millisecond), Ranked: []rankedFile{{Path: "new", Count: 1}}}
	c.put(old, now)
	c.put(newer, now)
	// 旧请求拿着 old 身份去做失效丢弃：不能删掉并发新请求刚发布的 newer，
	// 也不能因身份比较失败而无端提升版本戳。
	beforeVer := c.versionFor("")
	if c.discardIfSame("k", old) {
		t.Fatal("身份不匹配时不应删除")
	}
	if c.versionFor("") != beforeVer {
		t.Fatal("身份不匹配的丢弃不应提升版本")
	}
	got, ok := c.get("k", now)
	if !ok || got != newer {
		t.Fatalf("旧失效动作误删了新条目：ok=%v got=%+v", ok, got)
	}
	// deleteIfMatch 同样按身份判断（兼容别名）。
	if c.deleteIfMatch("k", old) {
		t.Fatal("身份不匹配时不应删除")
	}
	if _, ok := c.get("k", now); !ok {
		t.Fatal("身份不匹配的 deleteIfMatch 不应删除新条目")
	}
	if !c.deleteIfMatch("k", newer) {
		t.Fatal("身份匹配时应删除")
	}
}

func TestCacheCancelledPageNotPublished(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	// 提前取消：即使命中缓存摘要也必须返回取消，且不发布新条目
	s.CancelSearch("req-cancel-page")
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 5, RequestID: "req-cancel-page"})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Cancelled || len(res.Hits) != 0 || len(res.FileList) != 0 || len(res.Counts) != 0 {
		t.Fatalf("取消应统一为空结果：%+v", res)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatalf("取消失败分页不应删除仍然有效的旧摘要：%d 条", s.pageCacheStore().entryCount())
	}
	// 旧摘要仍然可用（取消的是一次分页请求，不是摘要本身）
	ok, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 5})
	if err != nil || ok.Cancelled || !ok.CacheHit || len(ok.Hits) != 5 {
		t.Fatalf("取消不应破坏已有合法摘要：%+v err=%v", ok, err)
	}
}

func TestCacheIncompletePageNotPublished(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "hit\n")
	s := &Searcher{}
	// 扫描完成、生成当前页之前，把文件改成不再命中：当前页实际命中数 ≠ 摘要计数。
	s.testHook = func(stage string) {
		if stage == "after-scan" {
			_ = os.WriteFile(filepath.Join(dir, "a.go"), []byte("nothing\n"), 0o644)
		}
	}
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Truncated || res.IncompleteReason == "" || len(res.Hits) != 0 {
		t.Fatalf("页阶段文件变化应标记不完整：%+v", res)
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatal("页阶段不完整的搜索不得发布缓存")
	}
}

func TestCacheWorkspaceClosed(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 5}); err != nil {
		t.Fatal(err)
	}
	beforeWalks := s.statsSnapshot()["walks"]
	if s.pageCacheStore().entryCount() == 0 {
		t.Fatal("首次扫描应写入缓存")
	}
	// 工作区关闭 / 切换：宿主失效入口按根清掉缓存。
	InvalidateWorkspaceCache(s, dir)
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatal("工作区关闭后应清掉该根下的摘要")
	}
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5, Limit: 5})
	if err != nil || page.Cancelled {
		t.Fatalf("重新搜索失败：%+v err=%v", page, err)
	}
	if page.CacheHit {
		t.Fatal("工作区关闭后不应再命中旧缓存")
	}
	if s.statsSnapshot()["walks"] != beforeWalks+1 {
		t.Fatalf("工作区关闭后应重新扫描：walks=%d", s.statsSnapshot()["walks"])
	}
}

func TestCacheFilesAndCountInvalidation(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	for _, n := range []string{"a", "b", "c"} {
		writeSearchFile(t, filepath.Join(dir, n+".go"), "hit\n")
	}
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "files", Limit: 1}); err != nil {
		t.Fatal(err)
	}
	// 删除前一页文件：files 模式后续页必须按新序列重算
	if err := os.Remove(filepath.Join(dir, "a.go")); err != nil {
		t.Fatal(err)
	}
	fp, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "files", Offset: 1, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if fp.CacheHit || !fp.SnapshotChanged || fp.Total != 2 || len(fp.FileList) != 1 || filepath.Base(fp.FileList[0]) != "c.go" {
		t.Fatalf("files 模式失效不对：%+v", fp)
	}
	// count 模式同样：先命中当前摘要（两文件），再删 b.go → 后续页重新计算
	cp0, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "count", Offset: 1, Limit: 1})
	if err != nil || !cp0.CacheHit || len(cp0.Counts) != 1 || filepath.Base(cp0.Counts[0].Path) != "c.go" {
		t.Fatalf("count 缓存页：%+v err=%v", cp0, err)
	}
	if err := os.Remove(filepath.Join(dir, "b.go")); err != nil {
		t.Fatal(err)
	}
	cp1, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "count", Offset: 0, Limit: 10})
	if err != nil || cp1.CacheHit || cp1.Total != 1 || len(cp1.Counts) != 1 || filepath.Base(cp1.Counts[0].Path) != "c.go" {
		t.Fatalf("count 删除后重扫：%+v err=%v", cp1, err)
	}
}

// 确保 files / count 模式也走完整摘要校验（而不是只看当前页文件）。
func TestCacheFilesCountValidateWholeSummary(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "files"}); err != nil {
		t.Fatal(err)
	}
	// 删除一页之外的文件（nomatch 不在摘要，但删除 b.go 会改变 total）
	if err := os.Remove(filepath.Join(dir, "b.go")); err != nil {
		t.Fatal(err)
	}
	fp, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "files", Offset: 1, Limit: 1})
	if err != nil || fp.CacheHit || !fp.SnapshotChanged || fp.Total != 2 {
		t.Fatalf("files 摘要校验未覆盖全部匹配：%+v err=%v", fp, err)
	}
}

// 用统计证明：摘要仍有效时翻页不重新遍历、不重新扫描全部正文。
func TestCacheHitNoFullRescanStats(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10}); err != nil {
		t.Fatal(err)
	}
	before := s.statsSnapshot()
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 20, Limit: 10})
	if err != nil || !page.CacheHit || page.Cancelled {
		t.Fatalf("page: %+v err=%v", page, err)
	}
	after := s.statsSnapshot()
	if after["walks"] != before["walks"] {
		t.Fatalf("缓存命中不应重新遍历：%d → %d", before["walks"], after["walks"])
	}
	if after["filesScanned"] != before["filesScanned"] {
		t.Fatalf("缓存命中不应重新扫描全部正文：%d → %d", before["filesScanned"], after["filesScanned"])
	}
	if after["metaChecks"] <= before["metaChecks"] {
		t.Fatal("缓存命中应执行摘要元数据校验（且计数可见）")
	}
	if after["pageFilesRead"]-before["pageFilesRead"] > 4 {
		t.Fatalf("只应重读当前页相关文件：%d", after["pageFilesRead"]-before["pageFilesRead"])
	}
	_ = fmt.Sprint()
}
