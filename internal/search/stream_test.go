package search

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeBig(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// multiLineBig 生成 >4 MiB 的多行文本，返回文件内容 + 目标行号（1-based）。
func multiLineBig(t *testing.T) (content string, midLine, endLine int) {
	t.Helper()
	var b strings.Builder
	b.WriteString("head needle one\n") // line 1
	filler := strings.Repeat("z", 250) + "\n"
	for b.Len() < searchMaxFileSize+(1<<20) {
		b.WriteString(filler)
	}
	midLine = strings.Count(b.String(), "\n") + 1
	b.WriteString("middle needle two\n")
	for i := 0; i < 32; i++ {
		b.WriteString(filler)
	}
	endLine = strings.Count(b.String(), "\n") + 1
	b.WriteString("tail needle three") // 末尾无换行
	return b.String(), midLine, endLine
}

func TestStreamLargeFileMultiLineAndModes(t *testing.T) {
	dir := t.TempDir()
	content, midLine, endLine := multiLineBig(t)
	writeBig(t, filepath.Join(dir, "big.txt"), content)
	s := &Searcher{}
	res, err := s.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Truncated || res.Cancelled || res.IncompleteReason != "" {
		t.Fatalf("大文件多行扫描应完整：%+v", res)
	}
	if res.Files != 1 || res.Oversized != 1 || res.Total != 3 {
		t.Fatalf("files=%d oversized=%d total=%d", res.Files, res.Oversized, res.Total)
	}
	wantLines := []int{1, midLine, endLine}
	for i, h := range res.Hits {
		if h.Line != wantLines[i] {
			t.Fatalf("第 %d 条行号 = %d，期望 %d", i, h.Line, wantLines[i])
		}
	}
	if res.Hits[0].Column != 6 {
		t.Fatalf("首行命中列号不对：%d", res.Hits[0].Column)
	}
	// 文件最后一个字节附近（无尾部换行）也要能命中
	if res.Hits[2].Preview == "" || !strings.Contains(res.Hits[2].Preview, "needle") {
		t.Fatalf("末行命中预览缺失：%+v", res.Hits[2])
	}

	// count / files 模式
	counts, err := s.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{OutputMode: "count"})
	if err != nil || len(counts.Counts) != 1 || counts.Counts[0].Count != 3 {
		t.Fatalf("count 模式不对：%+v err=%v", counts, err)
	}
	files, err := s.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{OutputMode: "files"})
	if err != nil || len(files.FileList) != 1 {
		t.Fatalf("files 模式不对：%+v err=%v", files, err)
	}
}

func TestStreamLargeFileContext(t *testing.T) {
	dir := t.TempDir()
	content, midLine, _ := multiLineBig(t)
	writeBig(t, filepath.Join(dir, "big.txt"), content)
	res, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "needle", SearchOptions{Context: 1})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Hits) != 3 {
		t.Fatalf("hits=%d", len(res.Hits))
	}
	// 首行命中：没有前文，后文是第 2 行 filler
	if len(res.Hits[0].Before) != 0 || len(res.Hits[0].After) != 1 || res.Hits[0].After[0].Line != 2 {
		t.Fatalf("首行上下文不对：%+v", res.Hits[0])
	}
	// 中间行命中：前文 filler、后文 filler
	mid := res.Hits[1]
	if len(mid.Before) != 1 || mid.Before[0].Line != midLine-1 || len(mid.After) != 1 || mid.After[0].Line != midLine+1 {
		t.Fatalf("中间行上下文不对：%+v", mid)
	}
	// 末行命中：有前文、无后文
	last := res.Hits[2]
	if len(last.Before) != 1 || len(last.After) != 0 {
		t.Fatalf("末行上下文不对：%+v", last)
	}
}

func TestStreamHugeSingleLineCrossChunk(t *testing.T) {
	dir := t.TempDir()
	total := (4 << 20) + (1 << 20) // 单行 > 4 MiB → 超长行分块路径
	line := bytes.Repeat([]byte("q"), total)
	// 1) 跨「物化 → 分块」切换边界（4 MiB）
	crossOff := (4 << 20) - 3
	copy(line[crossOff:], []byte("CROSS"))
	// 2) 跨长行阶段 64 KiB 分块边界的中文 + emoji
	emojiOff := (4 << 20) + (64 << 10) - 2
	emoji := "中文🎉中文"
	copy(line[emojiOff:], []byte(emoji))
	// 3) wholeWord 跨 64 KiB 分块边界：「 word 」被切在 wo|rd
	wordOff := (4 << 20) + 2*(64<<10) - 3
	copy(line[wordOff:], []byte(" word "))
	// 4) 非整词：qword 前有词字符，不应命中
	noWordOff := (4 << 20) + 3*(64<<10)
	copy(line[noWordOff:], []byte("qword"))
	// 5) 末尾（无换行）：大小写不敏感命中
	tailOff := total - 10
	copy(line[tailOff:], []byte(" needleXY"))
	path := filepath.Join(dir, "one-line.json")
	if err := os.WriteFile(path, line, 0o644); err != nil {
		t.Fatal(err)
	}
	s := &Searcher{}

	// 跨切换边界的字面量
	r, err := s.SearchWorkspaceAdvanced(dir, "CROSS", SearchOptions{})
	if err != nil || r.Truncated || r.Total != 1 || len(r.Hits) != 1 {
		t.Fatalf("CROSS: %+v err=%v", r, err)
	}
	h := r.Hits[0]
	if h.Line != 1 || h.Column != utf16Len(string(line[:crossOff]))+1 || h.Length != 5 {
		t.Fatalf("CROSS 位置不对：line=%d col=%d len=%d", h.Line, h.Column, h.Length)
	}
	if !strings.Contains(h.Preview, "CROSS") {
		t.Fatalf("CROSS 预览不对：%q", h.Preview)
	}
	// 同一行只算一行，不能被拆成多个逻辑行
	if r.Hits[0].Line != 1 {
		t.Fatalf("超长行应保持单一行号：%d", r.Hits[0].Line)
	}

	// 跨块中文 + emoji
	r, err = s.SearchWorkspaceAdvanced(dir, emoji, SearchOptions{})
	if err != nil || r.Truncated || r.Total != 1 {
		t.Fatalf("emoji: %+v err=%v", r, err)
	}
	if r.Hits[0].Column != utf16Len(string(line[:emojiOff]))+1 || r.Hits[0].Length != utf16Len(emoji) {
		t.Fatalf("emoji 列号/长度不对：col=%d len=%d", r.Hits[0].Column, r.Hits[0].Length)
	}

	// wholeWord：只命中「 word 」，不命中 qword / 边界外
	r, err = s.SearchWorkspaceAdvanced(dir, "word", SearchOptions{WholeWord: true})
	if err != nil || r.Truncated || r.Total != 1 {
		t.Fatalf("wholeWord: %+v err=%v", r, err)
	}
	if r.Hits[0].Column != utf16Len(string(line[:wordOff+1]))+1 {
		t.Fatalf("wholeWord 列号不对：%d", r.Hits[0].Column)
	}

	// 大小写敏感 / 不敏感
	r, err = s.SearchWorkspaceAdvanced(dir, "cross", SearchOptions{})
	if err != nil || r.Total != 1 {
		t.Fatalf("大小写不敏感应命中 CROSS：%+v err=%v", r, err)
	}
	r, err = s.SearchWorkspaceAdvanced(dir, "cross", SearchOptions{CaseSensitive: true})
	if err != nil || r.Total != 0 {
		t.Fatalf("大小写敏感不应命中 CROSS：%+v err=%v", r, err)
	}

	// 文件末尾（无换行）大小写不敏感命中
	r, err = s.SearchWorkspaceAdvanced(dir, "needlexy", SearchOptions{})
	if err != nil || r.Truncated || r.Total != 1 {
		t.Fatalf("末尾命中：%+v err=%v", r, err)
	}
	if r.Hits[0].Column != utf16Len(string(line[:tailOff+1]))+1 {
		// " needleXY" 从 tailOff 起：空格在 tailOff，needle 在 tailOff+1
		t.Fatalf("末尾列号不对：%d want %d", r.Hits[0].Column, utf16Len(string(line[:tailOff+1]))+1)
	}
}

// 16 MiB 以上的单行文本：跨多个 64 KiB 分块仍能定位（字面量流式匹配）。
func TestStream16MiBSingleLine(t *testing.T) {
	dir := t.TempDir()
	total := 17 << 20 // 17 MiB 单行
	line := bytes.Repeat([]byte("a"), total)
	needle := "tail-needle-16m"
	// 放在 16 MiB 之后、跨 64 KiB 边界的位置
	off := (16 << 20) + 3*(64<<10) - 3
	copy(line[off:], []byte(needle))
	path := filepath.Join(dir, "oneline.json")
	if err := os.WriteFile(path, line, 0o644); err != nil {
		t.Fatal(err)
	}
	r, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, needle, SearchOptions{})
	if err != nil || r.Truncated || r.Total != 1 || len(r.Hits) != 1 {
		t.Fatalf("16MiB 单行：%+v err=%v", r, err)
	}
	if r.Hits[0].Line != 1 || r.Hits[0].Column != utf16Len(string(line[:off]))+1 {
		t.Fatalf("16MiB 单行命中位置不对：line=%d col=%d", r.Hits[0].Line, r.Hits[0].Column)
	}
	if r.Hits[0].Length != len(needle) {
		t.Fatalf("命中长度不对：%d", r.Hits[0].Length)
	}
}

func TestStreamHugeLineRegexSkipped(t *testing.T) {
	dir := t.TempDir()
	content := strings.Repeat("q", searchMaxFileSize+4096) + "\nfound target\n"
	writeBig(t, filepath.Join(dir, "huge.txt"), content)
	s := &Searcher{}
	r, err := s.SearchWorkspaceAdvanced(dir, "target", SearchOptions{Regex: true})
	if err != nil {
		t.Fatal(err)
	}
	if !r.Truncated || r.SkippedLines != 1 || r.Total != 1 {
		t.Fatalf("超长行正则跳过不符合预期：trunc=%v skipped=%d total=%d", r.Truncated, r.SkippedLines, r.Total)
	}
	if !strings.Contains(r.IncompleteReason, "超长") {
		t.Fatalf("应说明超长行跳过原因：%q", r.IncompleteReason)
	}
	if r.Hits[0].Line != 2 {
		t.Fatalf("后续行仍应被扫描：%+v", r.Hits)
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatal("不完整结果不得进入分页缓存")
	}
	// 不允许把不完整结果当完整缓存复用：offset>0 仍要重新扫描并再次标记不完整
	r2, err := s.SearchWorkspaceAdvanced(dir, "target", SearchOptions{Regex: true, Offset: 0, Limit: 50})
	if err != nil || !r2.Truncated {
		t.Fatalf("再次扫描仍应不完整：%+v err=%v", r2, err)
	}
	if s.statsSnapshot()["walks"] != 2 {
		t.Fatalf("不完整结果不应命中缓存（walks=%d）", s.statsSnapshot()["walks"])
	}
}

func TestStreamLargeFileRegexAndZeroLength(t *testing.T) {
	dir := t.TempDir()
	var b strings.Builder
	filler := strings.Repeat("z", 250) + "\n"
	b.WriteString("target 42\n")
	for b.Len() < searchMaxFileSize+(1<<20) {
		b.WriteString(filler)
	}
	b.WriteString("\n") // 空行 1
	b.WriteString("target 7\n")
	b.WriteString("\n\n") // 空行 2、3
	b.WriteString("target x\n")
	writeBig(t, filepath.Join(dir, "big.log"), b.String())
	s := &Searcher{}
	r, err := s.SearchWorkspaceAdvanced(dir, `target \d+`, SearchOptions{Regex: true})
	if err != nil || r.Truncated || r.Total != 2 {
		t.Fatalf("大文件多行正则：%+v err=%v", r, err)
	}
	if r.Hits[0].Line != 1 || r.Hits[1].Line <= 1 {
		t.Fatalf("正则命中行号不对：%+v", r.Hits)
	}
	// 零长度匹配（^$）语义与旧路径一致
	r, err = s.SearchWorkspaceAdvanced(dir, `^$`, SearchOptions{Regex: true})
	if err != nil || r.Truncated || r.Total != 3 {
		t.Fatalf("零长度正则匹配不对：%+v err=%v", r, err)
	}
}

func TestStreamLargeFileCRLFBOMAndEOF(t *testing.T) {
	dir := t.TempDir()
	var b strings.Builder
	b.WriteString("\uFEFFstart NEEDLE\r\n")
	filler := strings.Repeat("z", 250) + "\r\n"
	for b.Len() < searchMaxFileSize+(1<<20) {
		b.WriteString(filler)
	}
	lastLine := strings.Count(b.String(), "\n") + 1
	b.WriteString("last NEEDLE") // 无换行
	writeBig(t, filepath.Join(dir, "crlf.txt"), b.String())
	r, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "needle", SearchOptions{})
	if err != nil || r.Truncated || r.Total != 2 {
		t.Fatalf("CRLF/BOM 大文件：%+v err=%v", r, err)
	}
	if r.Hits[0].Line != 1 || r.Hits[0].Column != 7 {
		t.Fatalf("BOM 首行命中不对：%+v", r.Hits[0])
	}
	if r.Hits[1].Line != lastLine {
		t.Fatalf("末行行号不对：got %d want %d", r.Hits[1].Line, lastLine)
	}
}

func TestStreamLargeFileDeepPaginationWithCheckpoints(t *testing.T) {
	dir := t.TempDir()
	const totalLines = 42000
	var b strings.Builder
	for i := 0; i < totalLines; i++ {
		fmt.Fprintf(&b, "hit %0100d\n", i) // 每行 1 个命中，行长 ~106B → 总 ~4.4 MiB
	}
	writeBig(t, filepath.Join(dir, "dense.txt"), b.String())
	s := &Searcher{}
	first, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 10})
	if err != nil || first.Truncated || first.Total != totalLines || len(first.Hits) != 10 {
		t.Fatalf("首页：%+v err=%v", first, err)
	}
	if first.Hits[9].Line != 10 {
		t.Fatalf("首页命中行号不对：%d", first.Hits[9].Line)
	}
	if s.statsSnapshot()["walks"] != 1 {
		t.Fatal("首次扫描应只遍历一次")
	}
	for _, off := range []int{25000, 39000, 10000} {
		page, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: off, Limit: 5, Context: 1})
		if err != nil || page.Truncated || !page.CacheHit {
			t.Fatalf("offset=%d 页：%+v err=%v", off, page, err)
		}
		if page.Total != totalLines || len(page.Hits) != 5 {
			t.Fatalf("offset=%d total=%d hits=%d", off, page.Total, len(page.Hits))
		}
		for i, h := range page.Hits {
			wantLine := off + i + 1
			if h.Line != wantLine {
				t.Fatalf("offset=%d 第 %d 条行号 = %d，期望 %d", off, i, h.Line, wantLine)
			}
			// context=1：前文是上一行（检查点续扫后环缓冲仍能补齐）
			if len(h.Before) != 1 || h.Before[0].Line != wantLine-1 {
				t.Fatalf("offset=%d 命中 %d 前文不对：%+v", off, wantLine, h.Before)
			}
			if i < 4 && (len(h.After) != 1 || h.After[0].Line != wantLine+1) {
				t.Fatalf("offset=%d 命中 %d 后文不对：%+v", off, wantLine, h.After)
			}
		}
	}
	if s.statsSnapshot()["walks"] != 1 {
		t.Fatal("深页翻页不应重新遍历整棵树")
	}
}

func TestPickCheckpoint(t *testing.T) {
	cps := []fileCheckpoint{{ByteOffset: 10, Line: 1, HitOrdinal: 1024}, {ByteOffset: 20, Line: 2, HitOrdinal: 2048}}
	if _, ok := pickCheckpoint(cps, 0); ok {
		t.Fatal("skip=0 不应选检查点")
	}
	if _, ok := pickCheckpoint(cps, 1000); ok {
		t.Fatal("没有 HitOrdinal ≤ skip 的检查点时不应选")
	}
	cp, ok := pickCheckpoint(cps, 2500)
	if !ok || cp.HitOrdinal != 2048 {
		t.Fatalf("应选最后一个 ≤ skip 的检查点：%+v", cp)
	}
}

func TestStreamLargeBinarySkipped(t *testing.T) {
	dir := t.TempDir()
	buf := bytes.Repeat([]byte("a"), searchMaxFileSize+1024)
	buf[100] = 0 // NUL → 二进制
	if err := os.WriteFile(filepath.Join(dir, "blob.txt"), buf, 0o644); err != nil {
		t.Fatal(err)
	}
	r, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "aaa", SearchOptions{})
	if err != nil || r.Files != 0 || r.Total != 0 {
		t.Fatalf("二进制大文件应被跳过：%+v err=%v", r, err)
	}
}

// 100 MiB 级多行文本：只在显式压力或非 -short 时跑（普通门禁可 -short 跳过）。
func TestStream100MiBMultiLine(t *testing.T) {
	if testing.Short() {
		t.Skip("short 模式跳过大文件压力测试")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "huge.log")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Repeat("f", 99) + "\n" // 100 字节
	block := strings.Repeat(line, 1024)    // 100 KiB
	const blocks = 1030                    // ≈ 103 MB
	for i := 0; i < blocks; i++ {
		if _, err := f.WriteString(block); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.WriteString("final NEEDLE_100M\n"); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	r, err := (&Searcher{}).SearchWorkspaceAdvanced(dir, "NEEDLE_100M", SearchOptions{})
	if err != nil || r.Truncated || r.Cancelled || r.Total != 1 {
		t.Fatalf("100MiB 大文件：%+v err=%v", r, err)
	}
	if r.Hits[0].Line != blocks*1024+1 {
		t.Fatalf("末行行号不对：%d", r.Hits[0].Line)
	}
	t.Logf("100MiB 文件扫描耗时 %v", time.Since(start))
}
