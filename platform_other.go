//go:build !windows

package main

// platform_other.go：非 Windows 平台的宿主 glue 桩，对应 platform_windows.go。
// 由 4 个同 build tag 的文件合并而来：
// windowicon_other.go · trayhost_other.go · devtools_other.go · screenshot_app_other.go。
//
// ⚠️ 必须带 //go:build !windows：Windows 版在 platform_windows.go。

import (
	"context"
	"fmt"
	"reflect"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/tray"
)

// ---- 任务栏图标 / 窗口显示（原 windowicon_other.go）----

// appIconID 是 exe 内嵌图标组编号。非 Windows 没有 rsrc 图标资源，能力为假（0）。
// 必须与 Windows 版同名：NewApp 的 notify.Deps.IconID 是平台无关代码，直接读它
// （交叉编译红过一次：只留了 appTrayIconID 函数，漏了这个符号本身）。
const appIconID = 0

func prepareIndependentPaint(_ *application.WebviewWindow) {}

func resumeCachedWindowPaint(_ *application.WebviewWindow) {}

func resumeCachedController(_ reflect.Value) error { return nil }

func skipInitialVisibilityPulse(_ reflect.Value) bool { return false }

func showWindowWhenReady(win *application.WebviewWindow, maximised bool) {
	if win == nil {
		return
	}
	if maximised {
		win.Maximise()
		return
	}
	win.Show()
}

// ---- 托盘接缝（原 trayhost_other.go）----
// 没有通知区域，能力一律为假。

func appTrayIconID() uintptr { return 0 }

func traySupported() bool { return tray.Supported() }

func systemShuttingDown() bool { return false }

// ---- 本进程窗口解析（原 windowicon_other.go 的 fork）----
// 浏览器 / 截图的 ParentForCall 与 FindParent 是 NewApp 里按 Deps 注入的平台无关代码，
// 这两个符号必须两平台都在（同上：漏一个就是整包编译不过）。

func parentForCall(ctx context.Context) uintptr { return 0 }

func findWailsWindow() uintptr { return 0 }

// ---- 开发者工具（原 devtools_other.go）----

// OpenDevTools 非 Windows 不支持（保留绑定方法，避免其它平台构建丢绑定）。
func (a *App) OpenDevTools(ctx context.Context) error {
	return fmt.Errorf("当前平台不支持打开开发者工具")
}

// attachIMEFocusRepair 非 Windows 无 WebView2/TSF，无需修复。
func attachIMEFocusRepair(*application.WebviewWindow) func() { return func() {} }

// attachDownloadGuard 非 Windows 无 WebView2，没有下载可取消（建窗总入口无条件调用，桩必须同名）。
func attachDownloadGuard(*application.WebviewWindow, string) {}
