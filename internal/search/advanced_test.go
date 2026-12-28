package search

import (
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

// 高级检索（AI search_text 一期 + 二期）的双路径护栏。
// 两条路径必须行为一致：rg 路径仅在用户机器装了 rg 时才跑，内置路径永远跑。
// 差异只比较「命中的文件 / 行 / 匹配文本 / 前后文」，不比较内部路径前缀与截断标记。

type advancedHitKey struct {
	name   string
	line   int
	match  string
	before string
	after  string
}

func normalizeAdvancedHits(hits []SearchHit) []advancedHitKey {
	out := make([]advancedHitKey, 0, len(hits))
	for _, h := range hits {
		key := advancedHitKey{
			name:  h.Name,
			line:  h.Line,
			match: previewMatch(h),
		}
		for _, c := range h.Before {
			key.before += c.Text + "|"
		}
		for _, c := range h.After {
			key.after += c.Text + "|"
		}
		out = append(out, key)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].name != out[j].name {
			return out[i].name < out[j].name
		}
		return out[i].line < out[j].line
	})
	return out
}

// dualPathSearch 依次用内置路径与（若可用）rg 路径跑同一组参数。
func dualPathSearch(t *testing.T, root, query string, opts SearchOptions, want []advancedHitKey) {
	t.Helper()
	t.Run("builtin", func(t *testing.T) {
		t.Setenv("DATALENS_NO_RG", "1")
		res, err := (&Searcher{}).SearchWorkspaceAdvanced(root, query, opts)
		if err != nil {
			t.Fatal(err)
		}
		got := normalizeAdvancedHits(res.Hits)
		assertAdvancedHits(t, got, want)
	})
	t.Run("rg", func(t *testing.T) {
		if _, err := exec.LookPath("rg"); err != nil {
			t.Skip("未安装 rg，跳过双路径对拍")
		}
		res := referenceRgSearch(t, root, query, opts)
		got := normalizeAdvancedHits(res.Hits)
		assertAdvancedHits(t, got, want)
	})
}

func assertAdvancedHits(t *testing.T, got, want []advancedHitKey) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("命中数 = %d，期望 %d：%+v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("第 %d 条命中 = %+v，期望 %+v", i, got[i], want[i])
		}
	}
}

func advancedFixture(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), "line before\nfoo(bar) and foo\nline after\n")
	writeSearchFile(t, filepath.Join(dir, "b.go"), "foobar foobar\nneedle\n")
	writeSearchFile(t, filepath.Join(dir, "tests", "a.test.go"), "foo(bar) in test\n")
	writeSearchFile(t, filepath.Join(dir, "notes.md"), "foo foo\n")
	return dir
}

func TestAdvancedRegex(t *testing.T) {
	dir := advancedFixture(t)
	dualPathSearch(t, dir, `foo\(bar\)`, SearchOptions{Regex: true}, []advancedHitKey{
		{name: "a.go", line: 2, match: "foo(bar)"},
		{name: "a.test.go", line: 1, match: "foo(bar)"},
	})
	// 字面量模式下同样的 pattern 一条都不该命中
	t.Setenv("DATALENS_NO_RG", "1")
	res, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, `foo\(bar\)`, SearchOptions{})
	if err != nil || len(res.Hits) != 0 {
		t.Fatalf("字面量模式不应命中正则 pattern：%+v err=%v", res, err)
	}
}

func TestAdvancedWholeWord(t *testing.T) {
	dir := advancedFixture(t)
	dualPathSearch(t, dir, "foo", SearchOptions{WholeWord: true}, []advancedHitKey{
		{name: "a.go", line: 2, match: "foo"},
		{name: "a.go", line: 2, match: "foo"}, // "foo(bar) and foo"
		{name: "a.test.go", line: 1, match: "foo"},
		{name: "notes.md", line: 1, match: "foo"},
		{name: "notes.md", line: 1, match: "foo"},
	})
}

func TestAdvancedExcludePattern(t *testing.T) {
	dir := advancedFixture(t)
	dualPathSearch(t, dir, "foo", SearchOptions{ExcludePattern: "*.test.go"}, []advancedHitKey{
		{name: "a.go", line: 2, match: "foo"},
		{name: "a.go", line: 2, match: "foo"},
		{name: "b.go", line: 1, match: "foo"},
		{name: "b.go", line: 1, match: "foo"},
		{name: "notes.md", line: 1, match: "foo"},
		{name: "notes.md", line: 1, match: "foo"},
	})
}

func TestAdvancedRegexPlusWholeWord(t *testing.T) {
	dir := advancedFixture(t)
	dualPathSearch(t, dir, "foo|needle", SearchOptions{Regex: true, WholeWord: true}, []advancedHitKey{
		{name: "a.go", line: 2, match: "foo"},
		{name: "a.go", line: 2, match: "foo"},
		{name: "a.test.go", line: 1, match: "foo"},
		{name: "b.go", line: 2, match: "needle"},
		{name: "notes.md", line: 1, match: "foo"},
		{name: "notes.md", line: 1, match: "foo"},
	})
}

func TestAdvancedMaxResults(t *testing.T) {
	dir := advancedFixture(t)
	t.Setenv("DATALENS_NO_RG", "1")
	res, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "foo", SearchOptions{MaxResults: 2})
	if err != nil {
		t.Fatal(err)
	}
	// maxResults 现作为 limit 别名：返回 2 条，total 是扫描到的全部命中（>2 表示还有下一页）。
	// Truncated 只表示「扫描被预算截断」，不再被分页改写，故这里不要求它为 true。
	if len(res.Hits) != 2 || res.Returned != 2 || res.Total <= 2 {
		t.Fatalf("maxResults=2 应得 2 条且 total>2，got %d returned=%d total=%d", len(res.Hits), res.Returned, res.Total)
	}
	// 上界钳到 1000，不报错
	res, err = (&Searcher{}).SearchWorkspaceAdvanced(dir, "foo", SearchOptions{MaxResults: 5000})
	if err != nil || len(res.Hits) == 0 {
		t.Fatalf("maxResults 超上界应回落，got %d err=%v", len(res.Hits), err)
	}
}

// ---------- 二期：outputMode / context ----------

func TestAdvancedContext(t *testing.T) {
	dir := advancedFixture(t)
	dualPathSearch(t, dir, "foo", SearchOptions{Context: 1, ExcludePattern: "*.test.go", MaxResults: 100}, []advancedHitKey{
		{name: "a.go", line: 2, match: "foo", before: "line before|", after: "line after|"},
		{name: "a.go", line: 2, match: "foo", before: "line before|", after: "line after|"},
		{name: "b.go", line: 1, match: "foo", before: "", after: "needle|"},
		{name: "b.go", line: 1, match: "foo", before: "", after: "needle|"},
		{name: "notes.md", line: 1, match: "foo"},
		{name: "notes.md", line: 1, match: "foo"},
	})
}

func TestAdvancedOutputModeFilesAndCount(t *testing.T) {
	dir := advancedFixture(t)
	// 内置路径逐项断言（rg 路径同参数对拍在下面）
	t.Setenv("DATALENS_NO_RG", "1")
	app := &Searcher{}
	wantFiles := []string{
		filepath.Join(dir, "a.go"),
		filepath.Join(dir, "b.go"),
		filepath.Join(dir, "notes.md"),
		filepath.Join(dir, "tests", "a.test.go"),
	}
	sort.Strings(wantFiles)
	files, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{OutputMode: "files", MaxResults: 100})
	if err != nil {
		t.Fatal(err)
	}
	if len(files.Hits) != 0 || len(files.FileList) != len(wantFiles) {
		t.Fatalf("files 模式应只有文件清单：hits=%d files=%v", len(files.Hits), files.FileList)
	}
	gotFiles := append([]string(nil), files.FileList...)
	sort.Strings(gotFiles)
	for i := range wantFiles {
		if gotFiles[i] != wantFiles[i] {
			t.Fatalf("files 清单 %d = %q，期望 %q", i, gotFiles[i], wantFiles[i])
		}
	}
	counts, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{OutputMode: "count", MaxResults: 100})
	if err != nil {
		t.Fatal(err)
	}
	if len(counts.Hits) != 0 || len(counts.Counts) != len(wantFiles) {
		t.Fatalf("count 模式应只有计数：hits=%d counts=%+v", len(counts.Hits), counts.Counts)
	}
	byPath := map[string]int{}
	for _, c := range counts.Counts {
		byPath[c.Path] = c.Count
	}
	if byPath[filepath.Join(dir, "b.go")] != 2 || byPath[filepath.Join(dir, "notes.md")] != 2 {
		t.Fatalf("count 计数不对：%+v", byPath)
	}

	// rg 可用时，对拍 files/count 两种输出形态
	if _, err := exec.LookPath("rg"); err == nil {
		t.Setenv("DATALENS_NO_RG", "")
		rgFiles := referenceRgSearch(t, dir, "foo", SearchOptions{OutputMode: "files", MaxResults: 100})
		if len(rgFiles.FileList) != len(wantFiles) {
			t.Fatalf("rg files 模式与内置路径漂移：%+v", rgFiles)
		}
		rgCounts := referenceRgSearch(t, dir, "foo", SearchOptions{OutputMode: "count", MaxResults: 100})
		if len(rgCounts.Counts) != len(wantFiles) {
			t.Fatalf("rg count 模式与内置路径漂移：%+v", rgCounts)
		}
	}
}

func TestAdvancedOptionsClampAndErrors(t *testing.T) {
	dir := advancedFixture(t)
	t.Setenv("DATALENS_NO_RG", "1")
	app := &Searcher{}
	if _, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{Regex: true, OutputMode: "bogus"}); err == nil {
		t.Fatal("非法 outputMode 应报错")
	}
	_, err := app.SearchWorkspaceAdvanced(dir, "(", SearchOptions{Regex: true})
	if err == nil {
		t.Fatal("非法正则应报错")
	}
	// 报错要点明不支持的语法与字面量替代，帮模型一轮改对（而非只回 Go 原始英文）
	if !strings.Contains(err.Error(), "前瞻") || !strings.Contains(err.Error(), "regex=false") {
		t.Fatalf("非法正则报错缺可行动提示：%v", err)
	}
	// context 上界钳到 3，不报错
	res, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{Context: 99, ExcludePattern: "*.test.go", MaxResults: 100})
	if err != nil || len(res.Hits) == 0 {
		t.Fatalf("context 超上界应回落：%+v err=%v", res, err)
	}
	for _, hit := range res.Hits {
		if len(hit.Before) > 3 || len(hit.After) > 3 {
			t.Fatalf("context 未被钳到 3：%+v", hit)
		}
	}
	// 旧入口零值兼容
	legacy, err := app.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{})
	if err != nil || len(legacy.Hits) != 1 || strings.ToLower(legacy.Hits[0].Name) != "b.go" {
		t.Fatalf("零选项应与老入口一致：%+v err=%v", legacy, err)
	}
}

// ---------- 三期：offset/limit 分页 + 计数回报 ----------

func TestAdvancedPagination(t *testing.T) {
	dir := advancedFixture(t)
	t.Setenv("DATALENS_NO_RG", "1")
	app := &Searcher{}

	// 先拿全部命中（旧 maxResults 兼容别名放大上限）
	all, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{MaxResults: 100})
	if err != nil {
		t.Fatal(err)
	}
	total := len(all.Hits)
	if total < 6 {
		t.Fatalf("夹具 foo 命中太少无法翻页测试，got %d", total)
	}

	// 默认 limit=50：一次拿全，回报 total/returned/offset
	def, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(def.Hits) != total || def.Total != total || def.Returned != total || def.Offset != 0 {
		t.Fatalf("默认分页回报不对：hits=%d total=%d returned=%d offset=%d",
			len(def.Hits), def.Total, def.Returned, def.Offset)
	}

	// 第一页 limit=2
	p1, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(p1.Hits) != 2 || p1.Returned != 2 || p1.Offset != 0 || p1.Total != total {
		t.Fatalf("第一页不对：hits=%d returned=%d offset=%d total=%d（期望 %d）",
			len(p1.Hits), p1.Returned, p1.Offset, p1.Total, total)
	}
	if p1.Hits[0].Path != all.Hits[0].Path || p1.Hits[0].Line != all.Hits[0].Line {
		t.Fatal("第一页第一条应与全量第一条一致（按服务返回顺序）")
	}

	// 第二页 offset=2 limit=2：应接上第一页之后
	p2, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{Offset: 2, Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(p2.Hits) != 2 || p2.Returned != 2 || p2.Offset != 2 || p2.Total != total {
		t.Fatalf("第二页不对：hits=%d returned=%d offset=%d total=%d（期望 %d）",
			len(p2.Hits), p2.Returned, p2.Offset, p2.Total, total)
	}
	if p2.Hits[0].Path != all.Hits[2].Path || p2.Hits[0].Line != all.Hits[2].Line {
		t.Fatal("第二页第一条应与全量第三条一致（offset 生效，按服务返回顺序）")
	}

	// offset 超出命中范围：返回空页，回报 offset 原样
	beyond, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{Offset: 100, Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(beyond.Hits) != 0 || beyond.Returned != 0 || beyond.Offset != 100 {
		t.Fatalf("超界页应为空：hits=%d returned=%d offset=%d", len(beyond.Hits), beyond.Returned, beyond.Offset)
	}
}

func TestAdvancedPaginationFilesAndCount(t *testing.T) {
	dir := advancedFixture(t)
	t.Setenv("DATALENS_NO_RG", "1")
	app := &Searcher{}
	// 先拿全部文件数作为基准
	allFiles, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{OutputMode: "files", MaxResults: 100})
	if err != nil {
		t.Fatal(err)
	}
	allFileCount := len(allFiles.FileList)
	if allFileCount < 3 {
		t.Fatalf("夹具文件数太少无法翻页测试，got %d", allFileCount)
	}
	files, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{OutputMode: "files", Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	// files/count 模式扫描上限放大到硬顶，total 应等于全部文件数
	if len(files.FileList) != 2 || files.Returned != 2 || files.Offset != 0 || files.Total != allFileCount {
		t.Fatalf("files 分页回报不对：files=%d returned=%d offset=%d total=%d（期望 %d）",
			len(files.FileList), files.Returned, files.Offset, files.Total, allFileCount)
	}
	counts, err := app.SearchWorkspaceAdvanced(dir, "foo", SearchOptions{OutputMode: "count", Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(counts.Counts) != 2 || counts.Returned != 2 || counts.Offset != 0 || counts.Total != allFileCount {
		t.Fatalf("count 分页回报不对：counts=%d returned=%d offset=%d total=%d（期望 %d）",
			len(counts.Counts), counts.Returned, counts.Offset, counts.Total, allFileCount)
	}
}

// AI 固定走 Go 引擎，直接调用 rg 作为小样本对照，避免两次实际都测到 Go。
func referenceRgSearch(t *testing.T, root, query string, opts SearchOptions) *SearchResult {
	t.Helper()
	spec, err := newSearchSpec(query, opts)
	if err != nil {
		t.Fatal(err)
	}
	spec.maxResults = searchHardMaxResults
	if !opts.IncludeIgnored {
		spec.ignore = LoadIgnoreRules(root)
	}
	spec.git = loadGitIgnore(root)
	r, ok := searchWithRipgrep(root, spec)
	if !ok {
		t.Fatal("rg 执行失败")
	}
	applyOutputMode(r, spec)
	return r
}

func TestAdvancedDensePages(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.go"), strings.Repeat("hit hit\n", 550))
	writeSearchFile(t, filepath.Join(dir, "b.go"), "hit")
	writeSearchFile(t, filepath.Join(dir, "hit.txt"), "nothing")
	for _, tc := range []struct {
		mode                    string
		offset, total, returned int
	}{
		{"content", 1000, 1102, 50}, {"content", 1099, 1102, 3}, {"files", 0, 3, 3}, {"count", 0, 3, 3},
	} {
		r, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: tc.offset, OutputMode: tc.mode, Context: 1})
		if err != nil || r.Truncated || r.Total != tc.total || r.Returned != tc.returned {
			t.Fatalf("%+v: %+v %v", tc, r, err)
		}
		if tc.mode == "count" && (r.Counts[1].Count != 1100 || r.Counts[0].Count != 0) {
			t.Fatal(r.Counts)
		}
		if tc.offset == 1099 && (r.Hits[1].Column != 5 || r.Hits[1].Line != 550 || len(r.Hits[1].Before) != 1 || r.Hits[2].Name != "b.go") {
			t.Fatal(r.Hits)
		}
	}
}

func TestAdvancedDeadlineAndLongLine(t *testing.T) {
	root := t.TempDir()
	writeSearchFile(t, filepath.Join(root, "a.txt"), strings.Repeat("x", searchMaxLineBytes+4)+"\n\nfound")
	spec, err := newSearchSpec("found", SearchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	r, err := scanAdvancedPage(root, spec, time.Now().Add(-time.Second))
	if err != nil || !r.Truncated || r.Files != 0 {
		t.Fatal(r, err)
	}
	for _, q := range []string{"found", "^$"} {
		r, err := (&Searcher{}).SearchWorkspaceAdvanced(root, q, SearchOptions{Regex: true})
		if err != nil || r.Truncated || r.Total != 1 {
			t.Fatal(q, r, err)
		}
	}
}

// 仅显式指定本地样本根目录时运行，不将开发机路径写进测试。
func BenchmarkAdvancedWorkspace(b *testing.B) {
	root := os.Getenv("CADT_SEARCH_BENCH_ROOT")
	if root == "" {
		b.Skip("set CADT_SEARCH_BENCH_ROOT")
	}
	for _, q := range []string{"流式连接", "appVersion", "func main"} {
		b.Run(q, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				r, err := (&Searcher{}).SearchWorkspaceAdvanced(root, q, SearchOptions{})
				if err != nil || r.Truncated {
					b.Fatalf("incomplete: %v", err)
				}
				b.ReportMetric(float64(r.Files), "files")
				b.ReportMetric(float64(r.Total), "hits")
			}
		})
	}
}

// 分页缓存基准：首页 = 全新 Searcher 完整扫描；第二/三页 = 同一 Searcher 的缓存命中页。
func BenchmarkAdvancedFirstPage(b *testing.B) {
	root := os.Getenv("CADT_SEARCH_BENCH_ROOT")
	if root == "" {
		b.Skip("set CADT_SEARCH_BENCH_ROOT")
	}
	for _, q := range []string{"流式连接", "appVersion", "func main", "search", "zzzz-nonexistent-424242"} {
		b.Run(q, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				r, err := (&Searcher{}).SearchWorkspaceAdvanced(root, q, SearchOptions{Limit: 50})
				if err != nil || r.Truncated {
					b.Fatalf("incomplete: %v", err)
				}
				b.ReportMetric(float64(r.Files), "files")
				b.ReportMetric(float64(r.Total), "hits")
			}
		})
	}
}

func BenchmarkAdvancedCachedPage(b *testing.B) {
	root := os.Getenv("CADT_SEARCH_BENCH_ROOT")
	if root == "" {
		b.Skip("set CADT_SEARCH_BENCH_ROOT")
	}
	for _, q := range []string{"流式连接", "appVersion", "func main", "search", "zzzz-nonexistent-424242"} {
		b.Run(q, func(b *testing.B) {
			s := &Searcher{}
			seed, err := s.SearchWorkspaceAdvanced(root, q, SearchOptions{Limit: 50})
			if err != nil || seed.Truncated {
				b.Fatalf("seed: %v", err)
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				off := 50
				if i%2 == 1 {
					off = 100
				}
				r, err := s.SearchWorkspaceAdvanced(root, q, SearchOptions{Offset: off, Limit: 50})
				if err != nil || r.Truncated || !r.CacheHit {
					b.Fatalf("page: %v err=%v cacheHit=%v", r, err, r != nil && r.CacheHit)
				}
			}
		})
	}
}

func TestAdvancedLongRegexPreview(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.txt"), strings.Repeat("行", 5000)+"\n"+strings.Repeat("中", 5000))
	r, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "中+", SearchOptions{Regex: true, Context: 1})
	if err != nil || r.Truncated || r.Total != 1 {
		t.Fatal(r, err)
	}
	h := r.Hits[0]
	if h.Length != 5000 || len(h.Preview) > 1600 || len(h.Before[0].Text) > 803 || strings.Contains(h.Preview+h.Before[0].Text, "�") {
		t.Fatal("预览截断应保持 UTF-8 及原始长度")
	}
}

func TestAdvancedOversized(t *testing.T) {
	root := t.TempDir()
	writeSearchFile(t, filepath.Join(root, "a.txt"), strings.Repeat("x", searchMaxFileSize+1))
	// 超 4 MiB 的文件走流式扫描（不再跳过正文）：单行 4 MiB+1 个 x → 全量统计、当前页只取前 50 条。
	r, err := (&Searcher{}).SearchWorkspaceAdvanced(root, "x", SearchOptions{Pattern: "a.txt"})
	if err != nil || r.Oversized != 1 || r.Files != 1 || r.Truncated || r.Cancelled {
		t.Fatal(r, err)
	}
	if r.Total != searchMaxFileSize+1 || r.Returned != searchDefaultLimit || len(r.Hits) != searchDefaultLimit {
		t.Fatalf("total=%d returned=%d hits=%d", r.Total, r.Returned, len(r.Hits))
	}
	if r.Hits[0].Line != 1 || r.Hits[0].Column != 1 || r.Hits[1].Column != 2 {
		t.Fatalf("命中行列不对：%+v %+v", r.Hits[0], r.Hits[1])
	}
}
