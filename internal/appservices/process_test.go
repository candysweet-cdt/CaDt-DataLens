package appservices

// 进程启停的真实路径测试。service_test.go 会把 procctlApplyCancel / procctlRegister 等
// 进程原语整体 mock 掉，于是漏掉了「cmd.Cancel 必须由 CommandContext 创建」这类只在真起
// 进程时才暴露的回归（症状：启动服务失败：exec: command with a non-nil Cancel was not
// created with CommandContext）。这里用测试二进制自身当子进程，零外部依赖、毫秒级退出。

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

const (
	helperEnv    = "APPSERVICES_HELPER"
	helperMarker = "appservices-helper-ok"
)

// TestMain 复用测试二进制充当 helper 子进程：环境变量命中时直接打印标记并退出，
// 不进入 m.Run()，因此不会递归启动测试。
func TestMain(m *testing.M) {
	if os.Getenv(helperEnv) == "1" {
		_, _ = os.Stdout.WriteString(helperMarker + "\n")
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// TestStartRealProcess 走真实 exec 路径启动一个进程并收齐它的输出。
func TestStartRealProcess(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("取测试二进制路径失败：%v", err)
	}
	t.Setenv(helperEnv, "1")

	r := New(Deps{})
	if err := r.Register(Spec{ID: "helper", Exe: exe}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.StopAll)
	if err := r.Start("helper"); err != nil {
		t.Fatalf("启动真实进程失败：%v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	for {
		if strings.Contains(strings.Join(r.Logs("helper"), "\n"), helperMarker) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("未收到 helper 输出，当前日志：%v", r.Logs("helper"))
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// TestStartMissingCwdFails 工作目录不存在时要在起进程之前给出可读原因，
// 而不是把 Windows 的 "The directory name is invalid" 抛给用户。
func TestStartMissingCwdFails(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "no-such-dir")
	r := New(Deps{})
	if err := r.Register(Spec{ID: "svc", Exe: "python", Cwd: missing}); err != nil {
		t.Fatal(err)
	}
	err := r.Start("svc")
	if err == nil {
		t.Fatal("工作目录不存在时应启动失败")
	}
	if !strings.Contains(err.Error(), "工作目录") || !strings.Contains(err.Error(), missing) {
		t.Fatalf("错误信息应指明缺失的目录：%v", err)
	}
	st, ok := r.Status("svc")
	if !ok || st.State != StateFailed || st.LastError == "" {
		t.Fatalf("Status = %+v ok=%v", st, ok)
	}
}

// TestStartCwdIsFileFails 工作目录指向文件时同样提前拦住。
func TestStartCwdIsFileFails(t *testing.T) {
	file := filepath.Join(t.TempDir(), "not-a-dir.txt")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := New(Deps{})
	if err := r.Register(Spec{ID: "svc", Exe: "python", Cwd: file}); err != nil {
		t.Fatal(err)
	}
	err := r.Start("svc")
	if err == nil || !strings.Contains(err.Error(), "不是目录") {
		t.Fatalf("应报工作目录不是目录：%v", err)
	}
}

func TestPumpOutputLineSemantics(t *testing.T) {
	r := New(Deps{})
	svc := newService(Spec{LogCapBytes: 4096})
	r.pumpOutput(svc, strings.NewReader("\r\n\n从这里开始\r\n带有\r内部字符\r\r\n末尾没有换行\r"))
	want := []string{"从这里开始", "带有\r内部字符", "末尾没有换行"}
	if !slices.Equal(svc.logs, want) {
		t.Fatalf("logs = %q, want %q", svc.logs, want)
	}
}

type serviceLogReader struct {
	remaining int
	fill      byte
	end       error
}

func (r *serviceLogReader) Read(p []byte) (int, error) {
	n := min(r.remaining, len(p))
	for i := range p[:n] {
		p[i] = r.fill
	}
	r.remaining -= n
	if r.remaining == 0 {
		return n, r.end
	}
	return n, nil
}

func TestPumpOutputKeepsBoundedUTF8PrefixAndContinues(t *testing.T) {
	r := New(Deps{})
	// One partial rune leaves two bytes for the following ASCII line.
	const capBytes = 63
	svc := newService(Spec{LogCapBytes: capBytes})
	src := io.MultiReader(
		strings.NewReader(strings.Repeat("星", 19)),
		&serviceLogReader{remaining: 4 << 20, fill: 'x', end: io.EOF},
		strings.NewReader("\r\nz"),
	)
	r.pumpOutput(svc, src)
	if len(svc.logs) != 2 || svc.logs[1] != "z" {
		t.Fatalf("expected ordered truncated line and later EOF line, got %q", svc.logs)
	}
	first := svc.logs[0]
	if !utf8.ValidString(first) || !strings.HasPrefix(first, "星星") || !strings.HasSuffix(first, serviceLogTruncated) {
		t.Fatalf("want valid UTF-8 and visible marker, got %q", first)
	}
	wantBytes := len(first) + len(svc.logs[1]) + 2
	if svc.logBytes != wantBytes || wantBytes > capBytes {
		t.Fatalf("retained %d payload bytes, expected %d (budget %d)", svc.logBytes, wantBytes, capBytes)
	}
}

func TestPumpOutputSingleReadRecordLimitAndErrors(t *testing.T) {
	r := New(Deps{})
	svc := newService(Spec{LogCapBytes: 2 * maxServiceLogRecordBytes})
	r.pumpOutput(svc, &serviceLogReader{remaining: 4 << 20, fill: 'x', end: errors.New("fixture read error")})
	if len(svc.logs) != 1 || len(svc.logs[0]) != maxServiceLogRecordBytes || !strings.HasSuffix(svc.logs[0], serviceLogTruncated) {
		t.Fatalf("long final line not handled: count=%d bytes=%d", len(svc.logs), svc.logBytes)
	}

	svc = newService(Spec{LogCapBytes: 1})
	r.pumpOutput(svc, strings.NewReader("not enough space\n"))
	if len(svc.logs) != 0 || svc.logBytes != 0 {
		t.Fatalf("budget cannot accommodate a nonempty line: %q", svc.logs)
	}

	svc = newService(Spec{LogCapBytes: 32})
	r.pumpOutput(svc, io.MultiReader(strings.NewReader("ok"), &serviceLogReader{remaining: 8192, fill: '\r', end: io.EOF}, strings.NewReader("\n")))
	if !slices.Equal(svc.logs, []string{"ok"}) {
		t.Fatalf("trailing CR never counts as truncated text: %q", svc.logs)
	}
}

type noProgressLogReader struct{}

func (noProgressLogReader) Read([]byte) (int, error) { return 0, nil }

func TestPumpOutputNoProgress(t *testing.T) {
	r := New(Deps{})
	svc := newService(Spec{LogCapBytes: 32})
	r.pumpOutput(svc, io.MultiReader(strings.NewReader("partial"), noProgressLogReader{}))
	if !slices.Equal(svc.logs, []string{"partial"}) {
		t.Fatalf("pending bytes should flush on no progress: %q", svc.logs)
	}
}

func TestAppendServiceLogHardByteLimit(t *testing.T) {
	svc := newService(Spec{LogCapBytes: 16})
	svc.appendLog("initial")
	svc.appendLog(strings.Repeat("海", 1000))
	if len(svc.logs) != 1 || !strings.HasSuffix(svc.logs[0], serviceLogTruncated) || !utf8.ValidString(svc.logs[0]) || svc.logBytes > 16 {
		t.Fatalf("a single oversized record escaped the budget: %q, %d bytes", svc.logs, svc.logBytes)
	}
	svc.appendLog("abc")
	svc.appendLog("def")
	svc.appendLog("ghi")
	if !slices.Equal(svc.logs, []string{"abc", "def", "ghi"}) || svc.logBytes != 12 {
		t.Fatalf("should keep newest complete records, got %q (%d bytes)", svc.logs, svc.logBytes)
	}

	tiny := newService(Spec{LogCapBytes: 2})
	tiny.appendLog("中文")
	if !slices.Equal(tiny.logs, []string{"."}) || tiny.logBytes != 2 {
		t.Fatalf("tiny budget must never split UTF-8: %q (%d bytes)", tiny.logs, tiny.logBytes)
	}
}

func TestPumpOutputConcurrentStreamsStayBounded(t *testing.T) {
	r := New(Deps{})
	svc := newService(Spec{LogCapBytes: 8192})
	var wg sync.WaitGroup
	for _, source := range []string{"stdout", "stderr"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var input strings.Builder
			for i := 0; i < 200; i++ {
				fmt.Fprintf(&input, "%s-%03d\n", source, i)
			}
			r.pumpOutput(svc, strings.NewReader(input.String()))
		}()
	}
	wg.Wait()
	if len(svc.logs) != 400 || svc.logBytes > svc.spec.LogCapBytes {
		t.Fatalf("lost lines or exceeded budget: count=%d bytes=%d", len(svc.logs), svc.logBytes)
	}
	expected := map[string]int{}
	for _, line := range svc.logs {
		tag, _, _ := strings.Cut(line, "-")
		if want := fmt.Sprintf("%s-%03d", tag, expected[tag]); line != want {
			t.Fatalf("lost order in %s: got %q want %q", tag, line, want)
		}
		expected[tag]++
	}
	if expected["stdout"] != 200 || expected["stderr"] != 200 {
		t.Fatalf("missing stream: %v", expected)
	}
}

func BenchmarkPumpUnterminatedServiceLog(b *testing.B) {
	for _, size := range []int{512 << 10, 4 << 20} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			r := New(Deps{})
			b.SetBytes(int64(size))
			b.ReportAllocs()
			for b.Loop() {
				svc := newService(Spec{LogCapBytes: 4096})
				r.pumpOutput(svc, &serviceLogReader{remaining: size, fill: 'x', end: io.EOF})
			}
		})
	}
}
