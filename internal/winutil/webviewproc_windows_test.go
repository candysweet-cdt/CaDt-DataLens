//go:build windows

package winutil

import (
	"errors"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"datalens/internal/executil"

	"golang.org/x/sys/windows"
)

// 命令行解析是身份核验的判据，几种真实形态都要认得（143 运行时实测）。
func TestWebView2BelongsTo(t *testing.T) {
	profile := `C:\Users\u\AppData\Roaming\CandySweet\CaDt-DataLens\BrowserSessions\hidden-abc_h`
	tests := []struct {
		name, cmd string
		want      bool
	}{
		{"主进程（带引号）", `"$WV\msedgewebview2.exe" --embedded-browser-webview=1 --user-data-dir="` + profile + `\EBWebView" --noerrdialogs`, true},
		{"crashpad（不带引号）", `"$WV\msedgewebview2.exe" --type=crashpad-handler --user-data-dir=` + profile + `\EBWebView /prefetch:4`, true},
		{"大小写不敏感", `--user-data-dir="c:\users\u\appdata\roaming\candysweet\cadt-datalens\browsersessions\HIDDEN-ABC_H\EBWebView"`, true},
		{"正好等于 profile（没有 EBWebView 一层）", `--user-data-dir=` + profile, true},
		{"前缀相同的另一个 profile", `--user-data-dir="` + profile + `2\EBWebView"`, false},
		{"别处的同名目录", `--user-data-dir="D:\other\BrowserSessions\hidden-abc_h\EBWebView"`, false},
		{"没有该参数", `"$WV\msedgewebview2.exe" --type=renderer`, false},
		{"profile 的孙目录", `--user-data-dir="` + profile + `\EBWebView\Default"`, false},
		{"引号没闭合", `--user-data-dir="` + profile, false},
	}
	for _, tt := range tests {
		if got := webview2BelongsTo(tt.cmd, profile); got != tt.want {
			t.Fatalf("%s：webview2BelongsTo = %v，期望 %v", tt.name, got, tt.want)
		}
	}
}

func TestWebView2Kind(t *testing.T) {
	tests := map[string]string{
		`"wv.exe" --user-data-dir="C:\p\EBWebView"`:                    "browser",
		`"wv.exe" --type=gpu-process --user-data-dir="C:\p\EBWebView"`: "gpu-process",
		`"wv.exe" --type=utility --utility-sub-type=a --type=renderer`: "utility", // 取第一个
	}
	for cmd, want := range tests {
		if got := webview2Kind(cmd); got != want {
			t.Fatalf("webview2Kind(%q) = %q，期望 %q", cmd, got, want)
		}
	}
}

// processExited 报告 pid 是否已经退出（打不开句柄按已退出处理）。
func processExited(pid uint32) bool {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return true
	}
	defer windows.CloseHandle(h)
	st, err := windows.WaitForSingleObject(h, 0)
	return err == nil && st == windows.WAIT_OBJECT_0
}

// TestTerminateWebView2VerifiedRefusesForeignProcess：核验不过一律不杀。
// 对照组是本测试自己拉起的普通子进程（不是 msedgewebview2.exe），调用终止后它必须还活着。
func TestTerminateWebView2VerifiedRefusesForeignProcess(t *testing.T) {
	// 直接起 ping.exe（不套 cmd /c）：套一层的话清理只杀得掉 cmd.exe，ping.exe 会残留约 60 秒
	cmd := exec.Command("ping", "-n", "60", "127.0.0.1")
	executil.HideCommandWindow(cmd)
	if err := cmd.Start(); err != nil {
		t.Skipf("拉不起对照进程：%v", err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	}()
	pid := uint32(cmd.Process.Pid)
	profile := filepath.Join(t.TempDir(), "hidden-x_h")
	err := TerminateWebView2Verified(pid, profile)
	if err == nil {
		t.Fatal("对照进程不是 WebView2，不应被终止")
	}
	if !errors.Is(err, ErrNotWebView2) {
		t.Fatalf("应以 ErrNotWebView2 拒绝，实际：%v", err)
	}
	time.Sleep(300 * time.Millisecond)
	if processExited(pid) {
		t.Fatal("对照进程被误杀了")
	}
	// 不存在的 PID：不 panic、不误判成功
	if err := TerminateWebView2Verified(^uint32(0), profile); err == nil {
		t.Fatal("不存在的 PID 不应报成功")
	}
}

// 用户名带空格的机器上，Chromium 给子进程传的参数是「整个参数加引号」的形态（值里没有空格时不加）。
// 认不出这一种的话，只有浏览器主进程匹配得到，子进程全部漏数。
func TestWebView2BelongsToSpacedPath(t *testing.T) {
	profile := `C:\Users\John Smith\AppData\Roaming\CandySweet\CaDt-DataLens\BrowserSessions\hidden-abc_h`
	for _, cmd := range []string{
		`--user-data-dir="` + profile + `\EBWebView"`,
		`"--user-data-dir=` + profile + `\EBWebView" --type=renderer --lang=zh-CN`,
	} {
		if !webview2BelongsTo(cmd, profile) {
			t.Fatalf("带空格路径的进程应归属 profile：%s", cmd)
		}
	}
	for _, cmd := range []string{
		`"--user-data-dir=` + profile + `2\EBWebView"`,
		`"--user-data-dir=C:\Users\John\Other\BrowserSessions\hidden-abc_h\EBWebView"`,
	} {
		if webview2BelongsTo(cmd, profile) {
			t.Fatalf("不该归属 profile：%s", cmd)
		}
	}
}

// 对外入口的硬护栏：不是「单个实例的目录」一律不数、不杀——否则把 BrowserSessions 根目录传进来，
// 全部可见标签的进程都会被当成目标。
func TestWebView2ProfileGuard(t *testing.T) {
	for _, dir := range []string{"", ".", `relative\hidden-x_h`, `C:\`, `C:`, `D:\hidden-x_h`, `\\server\share`} {
		if webview2ProfileOK(dir) {
			t.Fatalf("%q 不该被当成单个实例的目录", dir)
		}
	}
	if !webview2ProfileOK(`C:\Users\u\AppData\Roaming\CandySweet\BrowserSessions\hidden-abc_h`) {
		t.Fatal("实例目录应通过护栏")
	}
	if got := WebView2ProcessesByProfile(`C:\`); len(got) != 0 {
		t.Fatalf("盘符根不该数出进程：%+v", got)
	}
	if killed, _, err := TerminateWebView2GroupByProfile(`C:\`); killed != 0 || err == nil {
		t.Fatalf("盘符根应被拒绝：killed=%d err=%v", killed, err)
	}
}

// TestWebView2ProcessesByProfileFindsNothingForArbitraryDir：任意目录名下都不该匹配到任何进程
// （包括应用自己的 WebView2——它们属于别的 profile）。
func TestWebView2ProcessesByProfileFindsNothingForArbitraryDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "definitely-not-a-webview-profile")
	if got := WebView2ProcessesByProfile(dir); len(got) != 0 {
		t.Fatalf("不该匹配到进程，实际 %+v", got)
	}
	killed, _, err := TerminateWebView2GroupByProfile(dir)
	if killed != 0 || err != nil {
		t.Fatalf("没有匹配进程时不应终止任何东西：killed=%d err=%v", killed, err)
	}
}
