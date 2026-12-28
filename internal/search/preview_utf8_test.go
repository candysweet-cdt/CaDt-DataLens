package search

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

// 超长中文 / emoji 行作为上下文时：预览必须保持合法 UTF-8、不新增 U+FFFD、不超过 803 字节。
func TestPreviewUTF8HugeLineContext(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	content := strings.Repeat("中", 1_500_000) + "\n" + // 4.5 MB 纯中文行（Before）
		"hit\n" +
		strings.Repeat("😀", 1_200_000) + "\n" // 4.8 MB 纯 emoji 行（After）
	path := filepath.Join(dir, "mix.txt")
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Context: 1})
	if err != nil {
		t.Fatal(err)
	}
	if res.Truncated || len(res.Hits) != 1 || len(res.Hits[0].Before) != 1 || len(res.Hits[0].After) != 1 {
		t.Fatalf("unexpected result: %+v err=%v", res, err)
	}
	before := res.Hits[0].Before[0].Text
	after := res.Hits[0].After[0].Text
	if !utf8.ValidString(before) || !utf8.ValidString(after) {
		t.Fatalf("context 非法 UTF-8：before=%d bytes after=%d bytes", len(before), len(after))
	}
	if strings.ContainsRune(before, '\uFFFD') || strings.ContainsRune(after, '\uFFFD') {
		t.Fatal("不得凭空新增 U+FFFD")
	}
	if !strings.HasPrefix(before, "中") || !strings.HasPrefix(after, "😀") {
		t.Fatalf("内容开头被破坏：%q / %q", before[:min(12, len(before))], after[:min(12, len(after))])
	}
	if len(before) > 803 || len(after) > 803 {
		t.Fatalf("上下文过长：%d / %d", len(before), len(after))
	}
	// emoji 行 800 字节最多容纳 200 个完整 emoji（800 整除 4）
	if len(after) != 800 {
		t.Fatalf("emoji 边界不对：%d", len(after))
	}
}

// 798～804 字节附近的多字节边界：截断必须落在完整字符边界上。
func TestPreviewUTF8BoundaryAround800(t *testing.T) {
	cases := []struct {
		name  string
		line  string
		wantN int
	}{
		{"797ascii+中文", strings.Repeat("a", 797) + "中文", 800}, // 797+3=800 完整字符
		{"798ascii+中文", strings.Repeat("a", 798) + "中文", 798}, // 中文 3 字节会跨 800 → 停在 798
		{"799ascii+中文", strings.Repeat("a", 799) + "中文", 799}, // 同上
		{"中文266个", strings.Repeat("中", 300), 798},             // 266*3=798
		{"emoji200个", strings.Repeat("😀", 300), 800},          // 200*4=800
		{"ASCII与中文混合", strings.Repeat("a", 500) + strings.Repeat("中", 200), 500 + 100*3},
		{"中文与emoji混合", strings.Repeat("中", 200) + strings.Repeat("😀", 100), 200*3 + 50*4},
	}
	for _, c := range cases {
		got := searchContextPreview(c.line)
		if !utf8.ValidString(got) {
			t.Fatalf("%s: invalid UTF-8 (len=%d)", c.name, len(got))
		}
		if strings.ContainsRune(got, '\uFFFD') {
			t.Fatalf("%s: unexpected U+FFFD", c.name)
		}
		// 有截断时带 "…"（3 字节）
		wantLen := c.wantN
		if len(c.line) > 800 {
			wantLen += len("…")
		}
		if len(got) != wantLen {
			t.Fatalf("%s: len=%d want=%d", c.name, len(got), wantLen)
		}
		if len(got) > 803 {
			t.Fatalf("%s: too long %d", c.name, len(got))
		}
	}
}

// 超长行集成：首行前缀正好卡在 798/797 字节 + 中文字符，上下文来自长行本身。
func TestPreviewUTF8HugeLineBoundary(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	for _, tc := range []struct {
		name     string
		prefix   string
		wantText string
	}{
		{"798a+中", strings.Repeat("a", 798) + "中文", strings.Repeat("a", 798)},
		{"797a+中", strings.Repeat("a", 797) + "中文", strings.Repeat("a", 797) + "中"},
	} {
		dir := t.TempDir()
		content := tc.prefix + strings.Repeat("中", 2_000_000) + "\nhit\n"
		if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		res, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Context: 1})
		if err != nil || len(res.Hits) != 1 || len(res.Hits[0].Before) != 1 {
			t.Fatalf("%s: %+v err=%v", tc.name, res, err)
		}
		got := res.Hits[0].Before[0].Text
		if !utf8.ValidString(got) || strings.ContainsRune(got, '\uFFFD') {
			t.Fatalf("%s: invalid UTF-8", tc.name)
		}
		if got != tc.wantText {
			t.Fatalf("%s: got %d bytes want %d bytes", tc.name, len(got), len(tc.wantText))
		}
	}
}

// 输入本身含非法 UTF-8 字节：不 panic，命中与截断仍可用。
func TestPreviewUTF8InvalidInputDoesNotPanic(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	bad := strings.Repeat("\xff\xfe", 100) + strings.Repeat("a", 2_000_000) + strings.Repeat("\xff", 2_000_000)
	content := bad + "\nhit\n"
	if err := os.WriteFile(filepath.Join(dir, "bad.txt"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Context: 1})
	if err != nil || len(res.Hits) != 1 || len(res.Hits[0].Before) != 1 {
		t.Fatalf("非常规 UTF-8 输入处理失败：%+v err=%v", res, err)
	}
	if len(res.Hits[0].Before[0].Text) > 803 {
		t.Fatalf("context preview 过长：%d", len(res.Hits[0].Before[0].Text))
	}
}

// 命中本身跨块 + 上下文来自相邻中文行 + 首行/末行场景。
func TestPreviewUTF8CrossChunkAndEdges(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	// 行 1：超长中文行；行 2：普通行带命中；行 3：超长 emoji 行且命中位于末尾（跨块）。
	needle := "尾命中"
	line3 := strings.Repeat("😀", 1_200_000) + needle
	content := strings.Repeat("中", 1_500_000) + "\n" + "hit mid 中文 🎉 line\n" + line3
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, needle, SearchOptions{Context: 1})
	if err != nil || res.Truncated || len(res.Hits) != 1 {
		t.Fatalf("跨块命中 + 上下文：%+v err=%v", res, err)
	}
	h := res.Hits[0]
	if h.Line != 3 || len(h.Before) != 1 || h.Before[0].Line != 2 {
		t.Fatalf("hit=%+v", h)
	}
	if !strings.Contains(h.Preview, needle) || !utf8.ValidString(h.Preview) {
		t.Fatalf("preview=%q valid=%v", h.Preview, utf8.ValidString(h.Preview))
	}
	if h.Length != utf16Len(needle) {
		t.Fatalf("length=%d want %d", h.Length, utf16Len(needle))
	}
}
