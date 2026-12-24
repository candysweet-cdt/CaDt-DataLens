//go:build windows

package browser

// browser_pick_smoke_windows_test.go：真实 WebView2 下的初始化脚本注册/撤销冒烟。
//
// 守的是「点击指向网页元素提问必定整进程静默退出」那次事故（2026-12-08）：AddScriptToExecuteOnDocumentCreated
// 的第三个参数是完成回调 handler，不是 token 出参；传错会让 WebView2 对野指针调 AddRef，进程直接崩。
// 纯函数测试碰不到这条路径，必须真起一个 WebView2 实例。

import (
	"fmt"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
)

// TestBrowserInitScriptRegisterAndRemove 注册 → 新文档收到注入 → 撤销 → 新文档不再注入。
// 默认跳过（要本机 WebView2 与可见父窗口）：go test -v -run TestBrowserInitScriptRegisterAndRemove ./internal/browser/
func TestBrowserInitScriptRegisterAndRemove(t *testing.T) {
	if !testing.Verbose() {
		t.Skip("默认跳过；go test -v -run TestBrowserInitScriptRegisterAndRemove 显式运行（本机 WebView2 冒烟）")
	}

	hinst, _, _ := procBrowserGetModuleHandle.Call(0)
	clsPtr, _ := syscall.UTF16PtrFromString("CaDtBrowserPickTestWnd")
	var wc struct {
		cbSize, style               uint32
		lpfnWndProc                 uintptr
		cbClsExtra, cbWndExtra      int32
		hInstance, hIcon, hCursor   uintptr
		hbrBackground, lpszMenuName uintptr
		lpszClassName, hIconSm      uintptr
	}
	wc.cbSize = uint32(unsafe.Sizeof(wc))
	wc.lpfnWndProc = procBrowserDefWindowProcW.Addr()
	wc.hInstance = hinst
	wc.lpszClassName = uintptr(unsafe.Pointer(clsPtr))
	if r, _, _ := procBrowserRegisterClassW.Call(uintptr(unsafe.Pointer(&wc))); r == 0 {
		t.Fatal("注册测试窗口类失败")
	}
	hwnd, _, _ := procBrowserCreateWindowEx.Call(0, uintptr(unsafe.Pointer(clsPtr)), 0, 0x80000000, 0, 0, 480, 320, 0, 0, hinst, 0)
	if hwnd == 0 {
		t.Fatal("创建测试窗口失败")
	}
	procBrowserShowWindow.Call(hwnd, 4)
	defer procBrowserDestroyWindow.Call(hwnd)

	origParent := browserParentHWND
	browserParentHWND = func() uintptr { return hwnd }
	defer func() { browserParentHWND = origParent }()

	app := &Host{deps: Deps{VisibleProfileRoot: filepath.Join(t.TempDir(), "BrowserSessions")}}
	if _, err := app.BrowserOpen(nil, "t-pick-script", "about:blank", "test", false); err != nil {
		t.Fatalf("BrowserOpen: %v", err)
	}
	defer app.BrowserClose("t-pick-script")
	inst := browserGet("t-pick-script")
	if inst == nil || inst.webview == nil {
		t.Fatal("实例未就绪")
	}
	inst.emit = nil
	if err := browserHostRun(func() {
		bounds := edge.Rect{Left: 0, Top: 0, Right: 480, Bottom: 320}
		inst.chromium.ResizeWithBounds(&bounds)
	}); err != nil {
		t.Fatalf("Resize: %v", err)
	}

	// 注册：脚本 id 必须从完成回调拿到（旧实现传 &token 会在这里崩掉整个进程）
	if err := app.BrowserStartPick("t-pick-script", `window.__pickProbeInit = 'on';`); err != nil {
		t.Fatalf("BrowserStartPick: %v", err)
	}
	if inst.pickScriptID == "" {
		t.Fatal("注册后没有拿到脚本 id")
	}
	fmt.Printf("[pick-smoke] script id=%s\n", inst.pickScriptID)

	// 新文档（导航）应按注册脚本注入
	if err := app.BrowserNavigate("t-pick-script", "data:text/html,<html><head><title>a</title></head><body>a</body></html>"); err != nil {
		t.Fatalf("BrowserNavigate: %v", err)
	}
	if res, err := app.BrowserEval("t-pick-script", "String(window.__pickProbeInit)"); err != nil {
		t.Fatalf("BrowserEval: %v", err)
	} else if !strings.Contains(res, "on") {
		t.Fatalf("注册后新文档未注入脚本：%s", res)
	}

	// 撤销后新文档不再注入
	if err := app.BrowserStopPick("t-pick-script"); err != nil {
		t.Fatalf("BrowserStopPick: %v", err)
	}
	if inst.pickScriptID != "" {
		t.Fatalf("撤销后脚本 id 未清空：%s", inst.pickScriptID)
	}
	if err := app.BrowserNavigate("t-pick-script", "data:text/html,<html><head><title>b</title></head><body>b</body></html>"); err != nil {
		t.Fatalf("BrowserNavigate(2): %v", err)
	}
	if res, err := app.BrowserEval("t-pick-script", "String(window.__pickProbeInit)"); err != nil {
		t.Fatalf("BrowserEval(2): %v", err)
	} else if !strings.Contains(res, "undefined") {
		t.Fatalf("撤销后新文档仍在注入脚本：%s", res)
	}
	fmt.Printf("[pick-smoke] 注册与撤销均符合预期\n")
}
