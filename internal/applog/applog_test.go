package applog

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
)

func TestStandardLogWriter(t *testing.T) {
	closed, err := os.CreateTemp(t.TempDir(), "closed")
	if err != nil {
		t.Fatal(err)
	}
	if err := closed.Close(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name       string
		fileDown   bool
		stderrDown bool
	}{
		{name: "两个输出可用"},
		{name: "GUI 标准错误流不可用", stderrDown: true},
		{name: "文件不可用仍写控制台", fileDown: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var file, stderr bytes.Buffer
			var wantErr error
			writer := standardLogWriter{file: &file, stderr: &stderr}
			if tc.fileDown {
				writer.file = closed
				wantErr = os.ErrClosed
			}
			if tc.stderrDown {
				writer.stderr = closed
			}
			const message = "WebView2 diagnostic"
			err := log.New(writer, "", 0).Output(1, message)
			if !errors.Is(err, wantErr) {
				t.Fatalf("标准日志返回错误：%v，期望 %v", err, wantErr)
			}
			assertLogOutput(t, "文件", file.String(), message, tc.fileDown)
			assertLogOutput(t, "控制台", stderr.String(), message, tc.stderrDown)
		})
	}
}

func assertLogOutput(t *testing.T, name, got, message string, unavailable bool) {
	t.Helper()
	want := message + "\n"
	if unavailable {
		want = ""
	}
	if got != want {
		t.Fatalf("%s日志 = %q，期望 %q", name, got, want)
	}
}

func TestWritesAndPrunes(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 25; i++ {
		name := fmt.Sprintf("2020-01-01_00-00-%02d.txt", i)
		if err := os.WriteFile(filepath.Join(dir, name), []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	path, err := OpenAt(dir)
	if err != nil {
		t.Fatalf("OpenAt: %v", err)
	}
	defer Close()

	Write("error", "测试错误 %d", 42)
	Write("warn", "第一行\n第二行")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取日志：%v", err)
	}
	text := string(raw)
	for _, want := range []string{"[ERROR] 测试错误 42", "[WARN] 第一行", "[WARN] 第二行"} {
		if !strings.Contains(text, want) {
			t.Fatalf("日志缺少 %q：\n%s", want, text)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".txt") {
			count++
		}
	}
	if count != keep {
		t.Fatalf("日志保留 %d 个，期望 %d", count, keep)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("本次日志被误删：%v", err)
	}
	if got := FilePath(); got != path {
		t.Fatalf("FilePath = %q, want %q", got, path)
	}
}

func TestDevModeToggle(t *testing.T) {
	SetDevMode(true)
	defer SetDevMode(false)
	if !DevMode() {
		t.Fatal("DevMode 应为 true")
	}
	if got := OnOff(false); got != "关闭" {
		t.Fatalf("OnOff(false) = %q", got)
	}
}

// 崩溃现场归档：内容逐字节复制、源文件保留（是复制不是移动）、同名不覆盖而另存 -2。
func TestPreserveCrashedLogAtCopiesAndNeverOverwrites(t *testing.T) {
	srcDir := t.TempDir()
	src := filepath.Join(srcDir, "2026-11-25_00-12-02.txt")
	content := "panic: runtime error: slice bounds out of range\n\ngoroutine 1 [running]:\nmain.foo()\n"
	if err := os.WriteFile(src, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "crash")

	first, err := PreserveCrashedLogAt(dir, src)
	if err != nil {
		t.Fatalf("PreserveCrashedLogAt: %v", err)
	}
	if filepath.Base(first) != "2026-11-25_00-12-02.txt" {
		t.Fatalf("归档名 = %q", filepath.Base(first))
	}
	if raw, err := os.ReadFile(first); err != nil || string(raw) != content {
		t.Fatalf("归档内容不一致（err=%v）：\n%s", err, string(raw))
	}
	// 源文件必须还在：调用方随后还要用它、用户也可能手动去原路径取。
	if raw, err := os.ReadFile(src); err != nil || string(raw) != content {
		t.Fatalf("源日志被改动或删除（err=%v）", err)
	}

	second, err := PreserveCrashedLogAt(dir, src)
	if err != nil {
		t.Fatalf("第二次归档：%v", err)
	}
	if filepath.Base(second) != "2026-11-25_00-12-02-2.txt" {
		t.Fatalf("重名时应另存 -2，得到 %q", filepath.Base(second))
	}
	if raw, _ := os.ReadFile(first); string(raw) != content {
		t.Fatalf("第一次归档被覆盖：%s", string(raw))
	}
}

func TestPreserveCrashedLogAtErrors(t *testing.T) {
	dir := t.TempDir()
	if _, err := PreserveCrashedLogAt("", "x.txt"); err == nil {
		t.Fatal("归档目录为空应报错")
	}
	if _, err := PreserveCrashedLogAt(dir, "  "); err == nil {
		t.Fatal("源路径为空应报错")
	}
	// 源不存在是正常情形（上次会话没留日志），调用方靠 errors.Is 判定为「跳过」。
	if _, err := PreserveCrashedLogAt(dir, filepath.Join(dir, "nope.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("源不存在应返回 os.ErrNotExist，得到 %v", err)
	}
	// 失败时不留半截文件。
	if entries, err := os.ReadDir(dir); err == nil && len(entries) != 0 {
		t.Fatalf("失败路径不应留下归档文件：%v", entries)
	}
}

// TestConcurrentWriteKeepsLinesIntact 并发写入不得把行切断、不得丢行。
// 写路径已去掉全局锁（整块拼好后一次 Write，靠 os.File 内部的并发安全），
// 这条钉住「不持锁也不会串行」——行内容必须整行完整。
func TestConcurrentWriteKeepsLinesIntact(t *testing.T) {
	dir := t.TempDir()
	path, err := OpenAt(dir)
	if err != nil {
		t.Fatalf("OpenAt: %v", err)
	}
	defer Close()

	const goroutines, perG = 8, 60
	var wg sync.WaitGroup
	for g := 0; g < goroutines; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < perG; i++ {
				Write("info", "g%d-line%d", g, i)
			}
		}(g)
	}
	wg.Wait()

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取日志：%v", err)
	}
	lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	// 首行是 OpenAt 之后 Start 类调用可能写的横幅；这里只按「以 [INFO] 开头」的行核对
	seen := 0
	re := regexp.MustCompile(`^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[INFO\] g\d+-line\d+$`)
	for _, line := range lines {
		if !strings.Contains(line, "[INFO]") {
			continue
		}
		if !re.MatchString(line) {
			t.Fatalf("日志行被切断或串行：%q", line)
		}
		seen++
	}
	if seen != goroutines*perG {
		t.Fatalf("写入行数 = %d，期望 %d（掉行说明写路径丢数据）", seen, goroutines*perG)
	}
}
