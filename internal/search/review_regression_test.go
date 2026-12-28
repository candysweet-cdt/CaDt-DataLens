package search

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

// 回归：从稀疏检查点开始的第一页，也必须保留完整前文。
func TestReviewCheckpoint(t *testing.T) {
	dir := t.TempDir()

	writeSearchFile(
		t,
		filepath.Join(dir, "a.txt"),
		strings.Repeat("hit"+strings.Repeat("x", 4200)+"\n", 1100),
	)

	result, err := (&Searcher{}).SearchWorkspaceAdvanced(
		dir,
		"hit",
		SearchOptions{
			Offset:  1024,
			Limit:   1,
			Context: 3,
		},
	)

	if err != nil {
		t.Fatal(err)
	}
	if result == nil || len(result.Hits) != 1 {
		t.Fatalf("expected one hit, got %+v", result)
	}

	hit := result.Hits[0]

	if hit.Line != 1025 {
		t.Errorf("line=%d, want 1025", hit.Line)
	}

	if len(hit.Before) != 3 || len(hit.After) != 3 {
		t.Errorf(
			"line=%d before=%d after=%d truncated=%v",
			hit.Line,
			len(hit.Before),
			len(hit.After),
			result.Truncated,
		)
	}

	for i, line := range hit.Before {
		if line.Line != 1022+i {
			t.Errorf(
				"before[%d].Line=%d, want %d",
				i,
				line.Line,
				1022+i,
			)
		}
	}

	for i, line := range hit.After {
		if line.Line != 1026+i {
			t.Errorf(
				"after[%d].Line=%d, want %d",
				i,
				line.Line,
				1026+i,
			)
		}
	}

	if result.Truncated {
		t.Error("complete search should not be truncated")
	}
}

// 回归：删除前一页的命中文件后，后续分页不能使用过期排序摘要。
func TestReviewCache(t *testing.T) {
	dir := t.TempDir()
	searcher := &Searcher{}

	for _, name := range []string{"a", "b", "c"} {
		writeSearchFile(
			t,
			filepath.Join(dir, name+".go"),
			"hit",
		)
	}

	first, err := searcher.SearchWorkspaceAdvanced(
		dir,
		"hit",
		SearchOptions{Limit: 1},
	)

	if err != nil {
		t.Fatal(err)
	}
	if first == nil || first.Total != 3 {
		t.Fatalf("initial result=%+v, want total 3", first)
	}

	if err := os.Remove(filepath.Join(dir, "a.go")); err != nil {
		t.Fatal(err)
	}

	page, err := searcher.SearchWorkspaceAdvanced(
		dir,
		"hit",
		SearchOptions{
			Offset: 1,
			Limit:  1,
		},
	)

	if err != nil {
		t.Fatal(err)
	}
	if page == nil || len(page.Hits) != 1 {
		t.Fatalf("expected one hit, got %+v", page)
	}

	if page.Total != 2 || page.Hits[0].Name != "c.go" {
		t.Errorf(
			"total=%d got=%s cache=%v changed=%v",
			page.Total,
			page.Hits[0].Name,
			page.CacheHit,
			page.SnapshotChanged,
		)
	}

	if page.CacheHit {
		t.Error("stale cache must not be reused")
	}

	if !page.SnapshotChanged {
		t.Error("changed snapshot should be reported")
	}
}

// 回归：提前取消的请求即使命中 files 模式缓存，也必须返回取消状态。
func TestReviewCancel(t *testing.T) {
	dir := t.TempDir()
	searcher := &Searcher{}

	for _, name := range []string{"a", "b"} {
		writeSearchFile(
			t,
			filepath.Join(dir, name+".go"),
			"hit",
		)
	}

	first, err := searcher.SearchWorkspaceAdvanced(
		dir,
		"hit",
		SearchOptions{Limit: 1},
	)

	if err != nil {
		t.Fatal(err)
	}
	if first == nil || first.Total != 2 {
		t.Fatalf("unexpected initial result: %+v", first)
	}

	searcher.CancelSearch("early")

	result, err := searcher.SearchWorkspaceAdvanced(
		dir,
		"hit",
		SearchOptions{
			Offset:     1,
			Limit:      1,
			OutputMode: "files",
			RequestID:  "early",
		},
	)

	if err != nil {
		t.Fatal(err)
	}
	if result == nil {
		t.Fatal("nil search result")
	}

	if !result.Cancelled {
		t.Errorf(
			"cancelled=%v files=%v cache=%v",
			result.Cancelled,
			result.FileList,
			result.CacheHit,
		)
	}

	if len(result.FileList) != 0 ||
		len(result.Hits) != 0 ||
		len(result.Counts) != 0 {
		t.Error("cancelled request must not return normal search results")
	}
}

// 回归：超长中文上下文截断后必须保持合法 UTF-8。
func TestReviewLongContext(t *testing.T) {
	dir := t.TempDir()

	writeSearchFile(
		t,
		filepath.Join(dir, "a.txt"),
		"hit\n"+strings.Repeat("中", 1600000)+"\n",
	)

	result, err := (&Searcher{}).SearchWorkspaceAdvanced(
		dir,
		"hit",
		SearchOptions{Context: 1},
	)

	if err != nil {
		t.Fatal(err)
	}

	if result == nil ||
		len(result.Hits) != 1 ||
		len(result.Hits[0].After) != 1 {
		t.Fatalf("unexpected result: %+v", result)
	}

	text := result.Hits[0].After[0].Text

	if !utf8.ValidString(text) {
		t.Errorf("invalid UTF-8, bytes=%d", len(text))
	}

	if strings.ContainsRune(text, '\uFFFD') {
		t.Error("unexpected Unicode replacement character")
	}

	if !strings.HasPrefix(text, "中") {
		t.Error("context must preserve the original text")
	}

	if len(text) > 803 {
		t.Errorf("context preview is too long: %d bytes", len(text))
	}
}

// 保护性回归：超长行非 ASCII 大小写折叠目前可以通过，后续修复不能破坏。
func TestReviewFold(t *testing.T) {
	dir := t.TempDir()

	writeSearchFile(
		t,
		filepath.Join(dir, "a.txt"),
		"Äbc"+strings.Repeat("x", 5<<20),
	)

	result, err := (&Searcher{}).SearchWorkspaceAdvanced(
		dir,
		"ÄBC",
		SearchOptions{},
	)

	if err != nil {
		t.Fatal(err)
	}
	if result == nil {
		t.Fatal("nil search result")
	}

	if result.Total != 1 || result.Truncated {
		t.Errorf(
			"got=%d truncated=%v",
			result.Total,
			result.Truncated,
		)
	}
}
