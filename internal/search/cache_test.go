package search

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// hitFixture 生成多文件多命中的目录：a.go 60、b.go 60、c.txt 1（共 121 条内容命中）。
func hitFixture(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), strings.Repeat("hit alpha\n", 60))
	writeSearchFile(t, filepath.Join(dir, "b.go"), strings.Repeat("hit beta\n", 60))
	writeSearchFile(t, filepath.Join(dir, "c.txt"), "hit only once\n")
	writeSearchFile(t, filepath.Join(dir, "nomatch.txt"), "nothing here\n")
	return dir
}

func TestCachePagesReuseSummary(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	fresh := &Searcher{}
	all, err := fresh.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1000})
	if err != nil || all.Total != 121 || len(all.Hits) != 121 {
		t.Fatalf("基准全量扫描不对：total=%d hits=%d err=%v", all.Total, len(all.Hits), err)
	}

	s := &Searcher{}
	p0, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10})
	if err != nil || p0.CacheHit || p0.Total != 121 || len(p0.Hits) != 10 {
		t.Fatalf("第一页：%+v err=%v", p0, err)
	}
	st := s.statsSnapshot()
	if st["walks"] != 1 || st["filesScanned"] != 4 {
		t.Fatalf("第一页应遍历并扫描 4 个文件：%+v", st)
	}

	p1, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 10, Limit: 10})
	if err != nil || !p1.CacheHit || p1.Total != 121 || len(p1.Hits) != 10 {
		t.Fatalf("第二页应命中缓存：%+v err=%v", p1, err)
	}
	for i, h := range p1.Hits {
		w := all.Hits[10+i]
		if h.Path != w.Path || h.Line != w.Line || h.Column != w.Column || h.Preview != w.Preview {
			t.Fatalf("第二页第 %d 条与重新完整扫描不一致：%+v vs %+v", i, h, w)
		}
	}
	st = s.statsSnapshot()
	if st["walks"] != 1 || st["filesScanned"] != 4 {
		t.Fatalf("缓存命中不得重走整树 / 重扫全部正文：%+v", st)
	}
	if st["pageFilesRead"] == 0 || st["pageFilesRead"] > 3 {
		t.Fatalf("分页只应重读本页相关文件：%+v", st)
	}

	p2, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 20, Limit: 10})
	if err != nil || !p2.CacheHit || len(p2.Hits) != 10 || p2.Hits[0].Line != 21 {
		t.Fatalf("第三页：%+v err=%v", p2, err)
	}
	if p2.Hits[0].Line != all.Hits[20].Line || p2.Hits[0].Path != all.Hits[20].Path {
		t.Fatalf("第三页首条不一致：%+v vs %+v", p2.Hits[0], all.Hits[20])
	}

	// 改 limit / context 仍复用同一摘要
	p3, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 20, Limit: 5, Context: 1})
	if err != nil || !p3.CacheHit || len(p3.Hits) != 5 {
		t.Fatalf("改 limit/context 应复用缓存：%+v err=%v", p3, err)
	}
	if s.statsSnapshot()["walks"] != 1 {
		t.Fatal("改 limit/context 不应重新遍历")
	}
	if s.statsSnapshot()["cacheHits"] != 3 {
		t.Fatalf("cacheHits=%d", s.statsSnapshot()["cacheHits"])
	}

	// files / count 模式也复用同一份摘要
	filesFresh, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "files", Limit: 100})
	if err != nil || len(filesFresh.FileList) != 3 {
		t.Fatalf("files 基准：%+v err=%v", filesFresh, err)
	}
	filesPage, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "files", Offset: 1, Limit: 1})
	if err != nil || !filesPage.CacheHit || filesPage.Total != 3 || len(filesPage.FileList) != 1 {
		t.Fatalf("files 分页缓存：%+v err=%v", filesPage, err)
	}
	if filesPage.FileList[0] != filesFresh.FileList[1] {
		t.Fatalf("files 缓存页与全量不一致：%+v vs %+v", filesPage.FileList, filesFresh.FileList)
	}
	countsFresh, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "count", Limit: 100})
	if err != nil || len(countsFresh.Counts) != 3 {
		t.Fatalf("count 基准：%+v err=%v", countsFresh, err)
	}
	countsPage, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{OutputMode: "count", Offset: 1, Limit: 1})
	if err != nil || !countsPage.CacheHit || len(countsPage.Counts) != 1 || countsPage.Counts[0] != countsFresh.Counts[1] {
		t.Fatalf("count 分页缓存：%+v vs %+v err=%v", countsPage, countsFresh, err)
	}
	// offset 越界：空页但 total 仍准确，且不触发重扫
	beyond, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5000, Limit: 5})
	if err != nil || len(beyond.Hits) != 0 || beyond.Total != 121 || !beyond.CacheHit {
		t.Fatalf("越界页：%+v err=%v", beyond, err)
	}
}

func TestCacheKeyDistinguishesParameters(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10}); err != nil {
		t.Fatal(err)
	}
	base := s.statsSnapshot()["cacheHits"]
	cases := []struct {
		name string
		q    string
		opts SearchOptions
	}{
		{"query", "HIT", SearchOptions{Offset: 5, Limit: 5}},
		{"caseSensitive", "hit", SearchOptions{Offset: 5, Limit: 5, CaseSensitive: true}},
		{"regex", "hit", SearchOptions{Offset: 5, Limit: 5, Regex: true}},
		{"wholeWord", "hit", SearchOptions{Offset: 5, Limit: 5, WholeWord: true}},
		{"pattern", "hit", SearchOptions{Offset: 5, Limit: 5, Pattern: "*.go"}},
		{"excludePattern", "hit", SearchOptions{Offset: 5, Limit: 5, ExcludePattern: "*.txt"}},
		{"includeIgnored", "hit", SearchOptions{Offset: 5, Limit: 5, IncludeIgnored: true}},
	}
	for _, tc := range cases {
		res, err := s.SearchWorkspaceAdvanced(dir, tc.q, tc.opts)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if res.CacheHit {
			t.Fatalf("%s 改变参数后不应命中旧摘要缓存", tc.name)
		}
		if s.statsSnapshot()["cacheHits"] != base {
			t.Fatalf("%s: cacheHits 不应增长", tc.name)
		}
	}
}

func TestCacheKeyDistinguishesWorkspaceAndScope(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dirA, dirB := hitFixture(t), hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dirA, "hit", SearchOptions{Limit: 10}); err != nil {
		t.Fatal(err)
	}
	// 不同工作区不复用
	bPage, err := s.SearchWorkspaceAdvanced(dirB, "hit", SearchOptions{Offset: 5, Limit: 5})
	if err != nil || bPage.CacheHit {
		t.Fatalf("不同工作区不应命中缓存：%+v err=%v", bPage, err)
	}
	// 数据容器 / 授权作用域标识变化 → 不同键
	container := "scope-A"
	scoped := &Searcher{DataContainer: func(string) (string, error) { return container, nil }}
	if _, err := scoped.SearchWorkspaceAdvanced(dirA, "hit", SearchOptions{Limit: 10}); err != nil {
		t.Fatal(err)
	}
	container = "scope-B"
	page, err := scoped.SearchWorkspaceAdvanced(dirA, "hit", SearchOptions{Offset: 5, Limit: 5})
	if err != nil || page.CacheHit {
		t.Fatalf("作用域变化后不应命中旧作用域缓存：%+v err=%v", page, err)
	}
}

func TestCacheInvalidatedByIgnoreRuleChange(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	first, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10})
	if err != nil || first.Total != 121 {
		t.Fatalf("首次扫描：%+v err=%v", first, err)
	}
	writeIgnore(t, dir, "b.go\n")
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5, Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || page.Total != 61 {
		t.Fatalf("ignore 规则变化后应重扫且排除 b.go：cacheHit=%v total=%d", page.CacheHit, page.Total)
	}
	for _, h := range page.Hits {
		if strings.HasSuffix(h.Path, "b.go") {
			t.Fatalf("排除的 b.go 仍出现在结果：%+v", h)
		}
	}
}

func TestCacheInvalidatedByFileModification(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 5}); err != nil {
		t.Fatal(err)
	}
	// 修改本页待读文件（a.go 内容变大）
	writeSearchFile(t, filepath.Join(dir, "a.go"), strings.Repeat("hit alpha\n", 70))
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5, Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || !page.SnapshotChanged || page.Total != 131 {
		t.Fatalf("文件变化后应丢弃摘要并重扫：cacheHit=%v snapshotChanged=%v total=%d", page.CacheHit, page.SnapshotChanged, page.Total)
	}
	if s.statsSnapshot()["walks"] != 2 {
		t.Fatalf("应重新遍历一次：walks=%d", s.statsSnapshot()["walks"])
	}
}

func TestCacheNewFileVisibleOnRefreshScan(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10}); err != nil {
		t.Fatal(err)
	}
	// 新增匹配文件：offset=0 默认重新生成快照 → 看到新文件
	writeSearchFile(t, filepath.Join(dir, "d.go"), strings.Repeat("hit delta\n", 5))
	refreshed, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10})
	if err != nil || refreshed.CacheHit || refreshed.Total != 126 {
		t.Fatalf("offset=0 应重新扫描并看到新增文件：%+v err=%v", refreshed, err)
	}
	// 刷新后的快照可继续用于翻页
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5, Limit: 5})
	if err != nil || !page.CacheHit || page.Total != 126 {
		t.Fatalf("刷新后翻页：%+v err=%v", page, err)
	}
}

func TestCacheTTLAndLRUAndBudget(t *testing.T) {
	now := time.Now()
	// TTL 到期：惰性清理（不建定时器）
	c := newPageCache()
	c.put(&searchSummary{Key: "k", Created: now, Ranked: []rankedFile{{Path: "a", Count: 1}}}, now)
	if _, ok := c.get("k", now.Add(searchCacheTTL/2)); !ok {
		t.Fatal("TTL 内应命中")
	}
	if _, ok := c.get("k", now.Add(searchCacheTTL+time.Second)); ok {
		t.Fatal("TTL 到期应失效")
	}
	if c.entryCount() != 0 {
		t.Fatalf("过期条目应被惰性清理：%d", c.entryCount())
	}
	// 最大条目数（LRU 淘汰最久未用）
	c2 := newPageCache()
	for i := 0; i < searchCacheMaxEntries+1; i++ {
		key := "key" + string(rune('a'+i))
		c2.put(&searchSummary{Key: key, Created: now, Ranked: []rankedFile{{Path: "p", Count: 1}}}, now)
	}
	if c2.entryCount() != searchCacheMaxEntries {
		t.Fatalf("条目数应被上限约束：%d", c2.entryCount())
	}
	if _, ok := c2.get("keya", now); ok {
		t.Fatal("最久未用的条目应被淘汰")
	}
	// 超单条预算：直接不缓存
	c3 := newPageCache()
	huge := &searchSummary{Key: "huge", Created: now, Ranked: []rankedFile{{Path: strings.Repeat("x", searchCacheMaxBytes+1), Count: 1}}}
	c3.put(huge, now)
	if c3.entryCount() != 0 {
		t.Fatal("超过单条内存预算的结果不应缓存")
	}
	// 多条累积超预算：淘汰到预算内
	c4 := newPageCache()
	big := strings.Repeat("y", 4<<20) // 单条约 4 MiB
	for i := 0; i < 12; i++ {
		c4.put(&searchSummary{Key: "big" + string(rune('a'+i)), Created: now, Ranked: []rankedFile{{Path: big, Count: 1}}}, now)
	}
	if c4.totalBytes() > searchCacheMaxBytes {
		t.Fatalf("总内存预算超限：%d > %d", c4.totalBytes(), searchCacheMaxBytes)
	}
	if c4.entryCount() > searchCacheMaxEntries {
		t.Fatalf("条目数超限：%d", c4.entryCount())
	}
	// 并发重扫晚到的旧摘要不得覆盖更新的摘要
	c5 := newPageCache()
	newer := &searchSummary{Key: "same", Created: now, Ranked: []rankedFile{{Path: "new", Count: 1}}}
	older := &searchSummary{Key: "same", Created: now.Add(-time.Second), Ranked: []rankedFile{{Path: "old", Count: 1}}}
	c5.put(newer, now)
	c5.put(older, now)
	got, ok := c5.get("same", now)
	if !ok || got.Ranked[0].Path != "new" {
		t.Fatalf("更旧的摘要覆盖了更新的摘要：%+v", got)
	}
}

func TestCacheNotUsedForIncompleteScan(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	// 超长行 + 正则 → 不完整结果，不得缓存
	writeBig(t, filepath.Join(dir, "huge.txt"), strings.Repeat("q", searchMaxFileSize+2048)+"\nfound\n")
	s := &Searcher{}
	if r, err := s.SearchWorkspaceAdvanced(dir, "found", SearchOptions{Regex: true}); err != nil || !r.Truncated {
		t.Fatalf("应标记不完整：%+v err=%v", r, err)
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatal("不完整结果不得进入缓存")
	}
	page, err := s.SearchWorkspaceAdvanced(dir, "found", SearchOptions{Regex: true, Offset: 1, Limit: 5})
	if err != nil || page.CacheHit {
		t.Fatalf("不完整结果不得命中缓存：%+v err=%v", page, err)
	}
	if s.statsSnapshot()["walks"] != 2 {
		t.Fatalf("应重新扫描：walks=%d", s.statsSnapshot()["walks"])
	}
}

func TestCacheConcurrentAccess(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errCh := make(chan error, 64)
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 8; i++ {
				r, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: (g*11 + i*3) % 100, Limit: 5})
				if err != nil || r == nil || (r.Total != 121 && !r.Cancelled) {
					errCh <- err
					return
				}
			}
		}(g)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for _, q := range []string{"hit", "alpha", "beta", "none-such"} {
			if _, err := s.SearchWorkspaceAdvanced(dir, q, SearchOptions{Limit: 10}); err != nil {
				errCh <- err
				return
			}
		}
	}()
	wg.Wait()
	close(errCh)
	for err := range errCh {
		if err != nil {
			t.Fatalf("并发访问失败：%v", err)
		}
	}
	// 大量不同查询后缓存条目仍受上限约束
	for i := 0; i < 30; i++ {
		if _, err := s.SearchWorkspaceAdvanced(dir, "hit"+strings.Repeat("z", i%5), SearchOptions{Limit: 5}); err != nil {
			t.Fatal(err)
		}
	}
	if s.pageCacheStore().entryCount() > searchCacheMaxEntries {
		t.Fatalf("缓存条目无界增长：%d", s.pageCacheStore().entryCount())
	}
}

// 确保缓存命中后的页面与「关掉缓存重新完整扫描」完全一致（含 context 与多页）。
func TestCachePagesMatchFreshScanWithContext(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	cached := &Searcher{}
	if _, err := cached.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 5}); err != nil {
		t.Fatal(err)
	}
	for _, off := range []int{5, 60, 118} {
		got, err := cached.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: off, Limit: 5, Context: 1})
		if err != nil {
			t.Fatal(err)
		}
		fresh := &Searcher{}
		base, err := fresh.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1000, Context: 1})
		if err != nil {
			t.Fatal(err)
		}
		end := min(off+5, len(base.Hits))
		want := base.Hits[off:end]
		if len(got.Hits) != len(want) {
			t.Fatalf("offset=%d 命中数 %d != %d", off, len(got.Hits), len(want))
		}
		for i := range want {
			a, b := got.Hits[i], want[i]
			if a.Path != b.Path || a.Line != b.Line || a.Column != b.Column || len(a.Before) != len(b.Before) || len(a.After) != len(b.After) {
				t.Fatalf("offset=%d 第 %d 条不一致：%+v vs %+v", off, i, a, b)
			}
		}
	}
}

// 确有文件被删除时：缓存摘要失效并重扫（不返回已删除文件的陈旧结果）。
func TestCacheInvalidatedByFileDeletion(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 5}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "a.go")); err != nil {
		t.Fatal(err)
	}
	page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5, Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	if page.CacheHit || !page.SnapshotChanged || page.Total != 61 {
		t.Fatalf("删除文件后应重扫：cacheHit=%v snap=%v total=%d", page.CacheHit, page.SnapshotChanged, page.Total)
	}
	for _, h := range page.Hits {
		if strings.HasSuffix(h.Path, "a.go") {
			t.Fatalf("已删除的文件不应再出现：%+v", h)
		}
	}
}
