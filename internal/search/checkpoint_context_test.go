package search

import (
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// referenceFileHits 是可信基线：按「从文件开头开始」的旧语义一次性生成整文件的全部命中
// （含预览与 context），用于逐字段对照检查点恢复后的分页结果。
func referenceFileHits(path, name, dir string, lines []string, spec *searchSpec, context int) []SearchHit {
	var hits []SearchHit
	for li, line := range lines {
		if line == "" && !spec.regex {
			continue
		}
		for _, span := range spec.findMatches(line) {
			start, end := span[0], span[1]
			visibleEnd := end
			if end-start > 1024 {
				visibleEnd = start + searchPreviewBytes(line[start:end], 1024)
			}
			preview, mStart, mEnd := buildSearchPreview(line, start, visibleEnd-start)
			h := SearchHit{
				Path: path, Name: name, Dir: dir, Line: li + 1,
				Column: utf16Len(line[:start]) + 1, Length: utf16Len(line[start:end]),
				Preview: preview, MatchStart: mStart, MatchEnd: mEnd,
				nameHit: nameHitOf(name, spec), tier: tierSource,
			}
			for i := li - context; i < li; i++ {
				if i >= 0 {
					h.Before = append(h.Before, ContextLine{Line: i + 1, Text: searchContextPreview(lines[i])})
				}
			}
			for i := li + 1; i <= li+context && i < len(lines); i++ {
				h.After = append(h.After, ContextLine{Line: i + 1, Text: searchContextPreview(lines[i])})
			}
			hits = append(hits, h)
		}
	}
	return hits
}

func compareHitFields(t *testing.T, label string, got, want SearchHit) {
	t.Helper()
	if got.Path != want.Path || got.Line != want.Line || got.Column != want.Column || got.Length != want.Length ||
		got.Preview != want.Preview || got.MatchStart != want.MatchStart || got.MatchEnd != want.MatchEnd {
		t.Fatalf("%s 命中字段不一致：got=%+v want=%+v", label, got, want)
	}
	if !reflect.DeepEqual(got.Before, want.Before) {
		t.Fatalf("%s Before 不一致：\ngot =%+v\nwant=%+v", label, got.Before, want.Before)
	}
	if !reflect.DeepEqual(got.After, want.After) {
		t.Fatalf("%s After 不一致：\ngot =%+v\nwant=%+v", label, got.After, want.After)
	}
}

// TestCheckpointContextMatrix：检查点恢复后的分页结果必须与「从文件开头扫描」的参考结果
// 逐字段一致（Path/Line/Column/Length/Preview/Before/After/Total/Returned）。
func TestCheckpointContextMatrix(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	const nLines = 2100
	buildLines := func() []string {
		lines := make([]string, 0, nLines)
		for i := 1; i <= nLines; i++ {
			lines = append(lines, fmt.Sprintf("hit %06d ", i)+strings.Repeat("x", 2048-11))
		}
		return lines
	}
	offsets := []int{0, 1, 1022, 1023, 1024, 1025, 1026, 2047, 2048, 2049}
	contexts := []int{0, 1, 2, 3}
	variants := []struct {
		name    string
		sep     string
		bom     bool
		noFinal bool
	}{
		{"lf", "\n", false, false},
		{"crlf", "\r\n", false, false},
		{"bom", "\n", true, false},
		{"no-eol", "\n", false, true},
	}
	for _, v := range variants {
		t.Run(v.name, func(t *testing.T) {
			dir := t.TempDir()
			lines := buildLines()
			var b strings.Builder
			if v.bom {
				b.WriteString("\uFEFF")
			}
			for i, line := range lines {
				b.WriteString(line)
				if i < len(lines)-1 || !v.noFinal {
					b.WriteString(v.sep)
				}
			}
			path := filepath.Join(dir, "big.txt")
			writeBig(t, path, b.String())
			spec, err := newSearchSpec("hit", SearchOptions{})
			if err != nil {
				t.Fatal(err)
			}
			// BOM 行的首行文本按扫描语义去掉 BOM
			refLines := append([]string(nil), lines...)
			s := &Searcher{}
			if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
				t.Fatal(err)
			}
			for _, ctx := range contexts {
				ref := referenceFileHits(path, "big.txt", filepath.Base(dir), refLines, spec, ctx)
				// 参考结果的 Dir 与扫描一致：根下文件 relDir = filepath.Base(root)
				for _, off := range offsets {
					page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: off, Limit: 3, Context: ctx})
					if err != nil {
						t.Fatalf("ctx=%d off=%d: %v", ctx, off, err)
					}
					if page.Truncated || page.Cancelled {
						t.Fatalf("ctx=%d off=%d: 不应不完整/cancelled：%+v", ctx, off, page)
					}
					want := ref
					if off < len(want) {
						want = ref[off:]
					} else {
						want = nil
					}
					if len(want) > 3 {
						want = want[:3]
					}
					if page.Total != len(ref) || page.Returned != len(want) || len(page.Hits) != len(want) {
						t.Fatalf("ctx=%d off=%d: total=%d returned=%d wantTotal=%d wantReturned=%d", ctx, off, page.Total, page.Returned, len(ref), len(want))
					}
					for i := range want {
						compareHitFields(t, fmt.Sprintf("ctx=%d off=%d hit=%d", ctx, off, i), page.Hits[i], want[i])
					}
				}
			}
		})
	}
}

// TestCheckpointContextMultiHitAndDense：每行多个命中 / 部分行无命中 / 检查点附近中文与 emoji。
func TestCheckpointContextMultiHitAndDense(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	var lines []string
	for i := 1; i <= 1400; i++ {
		var line string
		if i%7 == 0 {
			line = fmt.Sprintf("no match line %04d ", i) + strings.Repeat("y", 3040)
		} else if i >= 1022 && i <= 1028 {
			line = fmt.Sprintf("hit 中文🎉 hit line %04d 汉字填充 ", i) + strings.Repeat("啊", 1000)
		} else {
			line = fmt.Sprintf("hit %04d hit ", i) + strings.Repeat("z", 3040)
		}
		lines = append(lines, line)
	}
	path := filepath.Join(dir, "multi.txt")
	writeBig(t, path, strings.Join(lines, "\n"))
	spec, err := newSearchSpec("hit", SearchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	if len(referenceFileHits(path, "multi.txt", filepath.Base(dir), lines, spec, 0)) <= 2048 {
		t.Fatalf("夹具命中不足")
	}
	for _, ctx := range []int{0, 1, 3} {
		ref := referenceFileHits(path, "multi.txt", filepath.Base(dir), lines, spec, ctx)
		for _, off := range []int{1, 1022, 1024, 1025, 2046, 2048, 2049} {
			page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: off, Limit: 4, Context: ctx})
			if err != nil || page.Truncated || page.Cancelled {
				t.Fatalf("ctx=%d off=%d: %+v err=%v", ctx, off, page, err)
			}
			if page.Total != len(ref) || len(page.Hits) != 4 {
				t.Fatalf("ctx=%d off=%d: total=%d hits=%d wantTotal=%d", ctx, off, page.Total, len(page.Hits), len(ref))
			}
			for i := 0; i < 4; i++ {
				compareHitFields(t, fmt.Sprintf("ctx=%d off=%d hit=%d", ctx, off, i), page.Hits[i], ref[off+i])
			}
		}
	}
}

// 深分页 offset=10000（每行一个命中 + 长行使文件超过 4 MiB 走流式检查点路径）。
func TestCheckpointDeepOffset10000(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	const n = 12000
	lines := make([]string, 0, n)
	for i := 1; i <= n; i++ {
		lines = append(lines, fmt.Sprintf("hit %05d ", i)+strings.Repeat("q", 344))
	}
	path := filepath.Join(dir, "deep.txt")
	writeBig(t, path, strings.Join(lines, "\n"))
	spec, err := newSearchSpec("hit", SearchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	for _, ctx := range []int{0, 3} {
		ref := referenceFileHits(path, "deep.txt", filepath.Base(dir), lines, spec, ctx)
		if len(ref) != n {
			t.Fatalf("参考命中数=%d", len(ref))
		}
		for _, off := range []int{10000, 10001, 11998} {
			page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: off, Limit: 3, Context: ctx})
			if err != nil || page.Cancelled || page.Truncated || !page.CacheHit {
				t.Fatalf("ctx=%d off=%d: %+v err=%v", ctx, off, page, err)
			}
			wantN := min(3, n-off)
			if page.Total != n || len(page.Hits) != wantN {
				t.Fatalf("ctx=%d off=%d: total=%d hits=%d want=%d", ctx, off, page.Total, len(page.Hits), wantN)
			}
			for i := 0; i < wantN; i++ {
				compareHitFields(t, fmt.Sprintf("ctx=%d off=%d hit=%d", ctx, off, i), page.Hits[i], ref[off+i])
			}
		}
	}
}

// 超长行前后夹普通行：检查点恢复后，跨长行边界的行号与上下文仍正确。
func TestCheckpointContextAroundLongLine(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	var b strings.Builder
	const normalCount = 1024
	lineText := func(i int) string { return fmt.Sprintf("mark %04d ", i) + strings.Repeat("x", 2048-10) }
	for i := 1; i <= normalCount; i++ {
		b.WriteString(lineText(i))
		b.WriteString("\n")
	}
	// 第 1025 行是一条超长单行（>4MiB），内含 1 个命中
	b.WriteString(strings.Repeat("z", 4<<20))
	b.WriteString(" mark huge ")
	b.WriteString(strings.Repeat("z", 1024))
	path := filepath.Join(dir, "mix.txt")
	writeBig(t, path, b.String())

	s := &Searcher{}
	// 先做一次扫描建立摘要与检查点
	first, err := s.SearchWorkspaceAdvanced(dir, "mark", SearchOptions{Limit: 1})
	if err != nil || first.Total != normalCount+1 {
		t.Fatalf("first: %+v err=%v", first, err)
	}
	// offset=1024 → 第 1025 行（超长行）命中，context=3：前 3 行是 1022/1023/1024
	page, err := s.SearchWorkspaceAdvanced(dir, "mark", SearchOptions{Offset: 1024, Limit: 1, Context: 3})
	if err != nil || page.Truncated || page.Cancelled || !page.CacheHit {
		t.Fatalf("page: %+v err=%v", page, err)
	}
	if len(page.Hits) != 1 {
		t.Fatalf("hits=%d", len(page.Hits))
	}
	h := page.Hits[0]
	if h.Line != 1025 {
		t.Fatalf("line=%d want 1025", h.Line)
	}
	if len(h.Before) != 3 || h.Before[0].Line != 1022 || h.Before[1].Line != 1023 || h.Before[2].Line != 1024 {
		t.Fatalf("Before=%+v", h.Before)
	}
	if len(h.After) != 0 {
		t.Fatalf("末行不应有 After：%+v", h.After)
	}
	// offset=1023 → 第 1024 行命中，After 是第 1025 行（超长行）的限长预览
	page2, err := s.SearchWorkspaceAdvanced(dir, "mark", SearchOptions{Offset: 1023, Limit: 1, Context: 3})
	if err != nil || page2.Truncated || len(page2.Hits) != 1 {
		t.Fatalf("page2: %+v err=%v", page2, err)
	}
	h2 := page2.Hits[0]
	if h2.Line != 1024 || len(h2.Before) != 3 || h2.Before[0].Line != 1021 {
		t.Fatalf("hit2=%+v", h2)
	}
	if len(h2.After) != 1 || h2.After[0].Line != 1025 || len(h2.After[0].Text) > 803 {
		t.Fatalf("hit2 After=%+v", h2.After)
	}
	_ = path
}
