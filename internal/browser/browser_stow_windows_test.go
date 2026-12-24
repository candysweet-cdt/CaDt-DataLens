//go:build windows

package browser

// 可见浏览器「常驻实例 + 离屏停靠」回归：创建后即停靠（Show 但整块在客户区之外）、
// 不激活标签也能导航/求值/截图、SetBounds 挂回内容区、Stow 再离屏、SetViewport 后台改视口。
// 默认跳过，显式运行：go test -v -run TestBrowserStowLifecycle ./internal/browser/

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

// browserTestCSSViewport 读页面真实的 CSS 视口（innerWidth/innerHeight）。
// 只断言 inst.vpWidth 验不出 DPI / ZoomFactor 换算错误，这里让页面自己报。
func browserTestCSSViewport(t *testing.T, app *Host, id string) (int, int) {
	t.Helper()
	raw, err := app.BrowserEval(id, "({w: window.innerWidth, h: window.innerHeight})")
	if err != nil {
		t.Fatalf("BrowserEval(innerWidth): %v", err)
	}
	var vp struct{ W, H int }
	if err := json.Unmarshal([]byte(raw), &vp); err != nil {
		t.Fatalf("视口结果解析失败：%q（%v）", raw, err)
	}
	return vp.W, vp.H
}

func browserTestAssertViewport(t *testing.T, app *Host, id string, wantW, wantH int) {
	t.Helper()
	gotW, gotH := browserTestCSSViewport(t, app, id)
	// DPI 与缩放换算存在浮点舍入，允许 1px 误差；差得更大就是换算错了
	if absInt(gotW-wantW) > 1 || absInt(gotH-wantH) > 1 {
		t.Fatalf("CSS 视口 = %dx%d，期望 %dx%d", gotW, gotH, wantW, wantH)
	}
}

func absInt(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

// browserTestClientOrigin 返回父窗口客户区左上角在屏幕坐标系的位置。
func browserTestClientOrigin(parent uintptr) (int32, int32) {
	var pt struct{ x, y int32 }
	_, _, _ = procHiddenTestClientToScreen.Call(parent, uintptr(unsafe.Pointer(&pt)))
	return pt.x, pt.y
}

// browserTestAssertOffscreen 断言控件整块落在父窗口客户区左侧之外。
func browserTestAssertOffscreen(t *testing.T, parent, ctl uintptr) {
	t.Helper()
	var rect struct{ left, top, right, bottom int32 }
	if r, _, _ := procHiddenTestGetWindowRect.Call(ctl, uintptr(unsafe.Pointer(&rect))); r == 0 {
		t.Fatal("GetWindowRect 失败")
	}
	originX, _ := browserTestClientOrigin(parent)
	if rect.right > originX+1 {
		t.Fatalf("控件没有完整离屏：right=%d 客户区原点 x=%d（rect=%+v）", rect.right, originX, rect)
	}
}

// TestBrowserStowLifecycle 覆盖后台常驻实例的完整生命周期。
func TestBrowserStowLifecycle(t *testing.T) {
	if !testing.Verbose() {
		t.Skip("默认跳过；go test -v -run TestBrowserStowLifecycle 显式运行（本机 WebView2 冒烟）")
	}
	hwnd := hiddenTestWindow(t)
	if hwnd == 0 {
		t.Fatal("创建测试宿主窗口失败")
	}
	defer procBrowserPostMessageW.Call(hwnd, hiddenTestWMQuit, 0, 0)

	origParent := browserParentHWND
	browserParentHWND = func() uintptr { return hwnd }
	defer func() { browserParentHWND = origParent }()

	app := &Host{deps: Deps{VisibleProfileRoot: filepath.Join(t.TempDir(), "BrowserSessions")}}
	if _, err := app.BrowserOpen(nil, "t-stow", "about:blank", "test", false); err != nil {
		t.Fatalf("BrowserOpen: %v", err)
	}
	defer browserTestCloseProfile(t, app, "t-stow")

	inst := browserGet("t-stow")
	if inst == nil || inst.webview == nil || inst.hwndCtl == 0 {
		t.Fatal("实例未就绪")
	}
	// 创建即停靠：Show 但整块在客户区之外（不是 Hide——后台标签必须持续渲染）
	if inst.place != browserPlaceStowed || !inst.visible {
		t.Fatalf("创建后应为离屏停靠态：place=%q visible=%v", inst.place, inst.visible)
	}
	browserTestAssertOffscreen(t, hwnd, inst.hwndCtl)

	// 不激活标签（不调 SetBounds）也能导航、求值
	if err := app.BrowserNavigate("t-stow", "data:text/html,<html><head><title>stow</title></head><body>ok</body></html>"); err != nil {
		t.Fatalf("BrowserNavigate: %v", err)
	}
	if got, err := app.BrowserEval("t-stow", "6*7"); err != nil || !strings.Contains(got, "42") {
		t.Fatalf("BrowserEval = %q, err=%v", got, err)
	}
	// 停靠态截图（旧实现会临时 Show 到内容区；现在离屏直接抓）
	shot, err := app.BrowserCaptureScreenshot("t-stow")
	if err != nil {
		t.Fatalf("停靠态 BrowserCaptureScreenshot: %v", err)
	}
	if len(shot) < 100 {
		t.Fatalf("截图数据过短：%d", len(shot))
	}

	// 后台改视口：控件物理尺寸按视口换算，页面 CSS 视口固定
	if err := app.BrowserSetViewport("t-stow", 800, 600); err != nil {
		t.Fatalf("BrowserSetViewport: %v", err)
	}
	if inst.vpWidth != 800 || inst.vpHeight != 600 {
		t.Fatalf("视口未生效：%dx%d", inst.vpWidth, inst.vpHeight)
	}
	// 页面自己报的 CSS 视口才是真结果：只断言 inst.vpWidth 验不出 DPI / ZoomFactor 换算错误
	browserTestAssertViewport(t, app, "t-stow", 800, 600)
	// 后台 resize 之后仍能截图
	if again, err := app.BrowserCaptureScreenshot("t-stow"); err != nil || len(again) < 100 {
		t.Fatalf("视口调整后截图失败：len=%d err=%v", len(again), err)
	}
	// 定格帧只服务挂在内容区的标签：停靠态返回空串（前端沿用上一帧/留白）
	if snap, err := app.BrowserSnapshot("t-stow"); err != nil || snap != "" {
		t.Fatalf("停靠态 BrowserSnapshot = %q, err=%v（应为空串）", snap, err)
	}

	// 用户打开标签：挂回内容区（容器与视口同比例，CSS 视口应恒为 800×600）
	if err := app.BrowserSetBounds("t-stow", 0, 0, 640, 480, 800, 600); err != nil {
		t.Fatalf("BrowserSetBounds: %v", err)
	}
	if inst.place != browserPlaceAttached || !inst.visible {
		t.Fatalf("SetBounds 后应为挂载态：place=%q visible=%v", inst.place, inst.visible)
	}
	browserTestAssertViewport(t, app, "t-stow", 800, 600)

	// 内容区没有可用矩形（标签被收起 / 缩到 0）：SetBounds(w<=0) 应停靠而不是 Hide，
	// 固定视口在停靠后保持不变。
	if err := app.BrowserSetBounds("t-stow", 0, 0, 0, 0, 0, 0); err != nil {
		t.Fatalf("BrowserSetBounds(0x0): %v", err)
	}
	if inst.place != browserPlaceStowed || !inst.visible {
		t.Fatalf("SetBounds(0x0) 后应为停靠态：place=%q visible=%v", inst.place, inst.visible)
	}
	browserTestAssertViewport(t, app, "t-stow", 800, 600)
	browserTestAssertOffscreen(t, hwnd, inst.hwndCtl)

	// 再挂回，切走时走 BrowserStow：自适应（0,0）会清除固定视口，页面视口回到容器 CSS 尺寸
	if err := app.BrowserSetBounds("t-stow", 0, 0, 640, 480, 800, 600); err != nil {
		t.Fatalf("BrowserSetBounds(再次挂载): %v", err)
	}
	if err := app.BrowserStow("t-stow", 0, 0); err != nil {
		t.Fatalf("BrowserStow(自适应): %v", err)
	}
	if inst.place != browserPlaceStowed || !inst.visible {
		t.Fatalf("BrowserStow 后应为离屏停靠态：place=%q visible=%v", inst.place, inst.visible)
	}
	browserTestAssertViewport(t, app, "t-stow", 640, 480)
	browserTestAssertOffscreen(t, hwnd, inst.hwndCtl)

	// 后台显式固定视口（编辑器切走时把 doc.browserViewport 一起下发）：CSS 视口必须跟着变
	if err := app.BrowserStow("t-stow", 800, 600); err != nil {
		t.Fatalf("BrowserStow(固定视口): %v", err)
	}
	browserTestAssertViewport(t, app, "t-stow", 800, 600)

	// 状态面把呈现状态带给前端（HUD 行显示后台运行 / 你正在查看）
	state, err := app.BrowserState("t-stow")
	if err != nil {
		t.Fatalf("BrowserState: %v", err)
	}
	if state["place"] != browserPlaceStowed {
		t.Fatalf("BrowserState.place = %v", state["place"])
	}
	if state["visible"] != true {
		t.Fatalf("BrowserState.visible = %v", state["visible"])
	}
}

// TestBrowserRecoversPlacement 用真实控件验证自检和延迟重绘；测试 profile 在临时目录。
func TestBrowserRecoversPlacement(t *testing.T) {
	if !testing.Verbose() {
		t.Skip("默认跳过；go test -v -run TestBrowserRecoversPlacement 显式运行（本机 WebView2 冒烟）")
	}
	parent := hiddenTestWindow(t)
	origParent := browserParentHWND
	browserParentHWND = func() uintptr { return parent }
	defer func() { browserParentHWND = origParent }()

	app := &Host{deps: Deps{VisibleProfileRoot: filepath.Join(t.TempDir(), "BrowserSessions")}}
	const id = "t-recover-placement"
	if _, err := app.BrowserOpen(nil, id, "about:blank", "test", false); err != nil {
		t.Fatal(err)
	}
	defer browserTestCloseProfile(t, app, id)

	t.Run("同尺寸移动保留最新坐标", func(t *testing.T) {
		// 同一宿主任务内下发两次摆位，保证第二次早于第一次的延迟重绘。
		if err := browserHostRun(func() {
			inst := browserGet(id)
			browserAttachControl(inst, 20, 30, 480, 320, 0, 0)
			browserAttachControl(inst, 160, 140, 480, 320, 0, 0)
		}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(4 * browserResizeNudgeDelay)
		browserTestAssertNativeBounds(t, id, edge.Rect{Left: 160, Top: 140, Right: 640, Bottom: 460})
	})

	for _, tc := range []struct {
		name   string
		remove func() error
	}{
		{"离屏停靠后按原矩形挂回", func() error { return app.BrowserStow(id, 0, 0) }},
		{"隐藏后按原矩形挂回", func() error { return app.BrowserSetVisible(id, false) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.remove(); err != nil {
				t.Fatal(err)
			}
			if err := app.BrowserEnsureZ(id); !errors.Is(err, errBrowserNeedsRelayout) {
				t.Fatalf("BrowserEnsureZ = %v，期望通知前端重新摆位", err)
			}
			// 前端收到自检失败后的下一次同步会重发原矩形。
			if err := app.BrowserSetBounds(id, 160, 140, 480, 320, 0, 0); err != nil {
				t.Fatal(err)
			}
			if err := app.BrowserEnsureZ(id); err != nil {
				t.Fatalf("挂回后自检失败：%v", err)
			}
			time.Sleep(4 * browserResizeNudgeDelay)
			browserTestAssertNativeBounds(t, id, edge.Rect{Left: 160, Top: 140, Right: 640, Bottom: 460})
		})
	}
}

func browserTestAssertNativeBounds(t *testing.T, id string, want edge.Rect) {
	t.Helper()
	var checkErr error
	if err := browserHostRun(func() {
		inst := browserGet(id)
		if visible, _, _ := procBrowserIsWindowVisible.Call(inst.hwndCtl); visible == 0 {
			checkErr = fmt.Errorf("控件 HWND 不可见")
			return
		}
		got, err := inst.controller.GetBounds()
		if err != nil {
			checkErr = err
		} else if *got != want {
			checkErr = fmt.Errorf("控件矩形 = %+v，期望 %+v", *got, want)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if checkErr != nil {
		t.Fatal(checkErr)
	}
}

// browserTestCloseProfile 等 WebView2 退出后再让 t.TempDir 清理其 profile。
func browserTestCloseProfile(t *testing.T, app *Host, id string) {
	t.Helper()
	var process windows.Handle
	var processErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil {
			return
		}
		pid, err := wvInt32Out(inst.webview, wvSlotGetBrowserProcessID)
		if err != nil {
			processErr = err
			return
		}
		process, processErr = windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	})
	if err := app.BrowserClose(id); err != nil {
		t.Errorf("关闭测试 WebView2：%v", err)
	}
	if err := errors.Join(jobErr, processErr); err != nil {
		t.Errorf("获取测试 WebView2 进程：%v", err)
	}
	if process != 0 {
		defer windows.CloseHandle(process)
		if status, err := windows.WaitForSingleObject(process, 5000); err != nil || status != windows.WAIT_OBJECT_0 {
			t.Errorf("等待测试 WebView2 退出：状态 %d，错误 %v", status, err)
		}
	}
}
