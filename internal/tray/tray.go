// Package tray：Windows 通知区域（系统托盘）图标。
//
// 只做「关闭窗口时最小化到后台」需要的那点事：一个隐藏的消息窗口、一个图标、
// 一个右键菜单（显示主窗口 / 屏幕截图 / 退出）。全部走 user32 / shell32 的 syscall，
// 不引第三方库——项目取向是「单 exe、零依赖、系统提供引擎」。
//
// 平台差异由构建标签切：Windows 有真实实现，其它平台是空桩（Supported() == false），
// 宿主据此决定要不要把「最小化到托盘」这条路走通。
package tray

// Deps 是托盘引擎的日志依赖（由 New(Options) 折算）。
type Deps struct {
	Logf func(level string, format string, args ...any)
}

// Options 是托盘的构造参数。
type Options struct {
	// Logf 诊断日志（根壳注入 writeAppLog；未注入时托盘诊断静默）。
	Logf func(level string, format string, args ...any)
	// IconID 是 exe 内嵌图标组编号（见根目录 platform_windows.go 的 appIconID）。
	IconID uintptr
	// Tooltip 是悬停提示（超长自动截断）。
	Tooltip string
	// OnShow 是「左键单击 / 双击图标」与「右键菜单 → 显示主窗口」的回调。
	OnShow func()
	// OnCapture 是「右键菜单 → 屏幕截图」的回调；为 nil 时菜单里不出这一项（平台不支持截图时）。
	OnCapture func()
	// OnQuit 是「右键菜单 → 退出」的回调。
	OnQuit func()
}

// 右键菜单项的命令 id（WM_COMMAND 的低字）。只是逻辑编号，与平台无关。
const (
	menuShowID    = 1
	menuCaptureID = 2
	menuQuitID    = 3
)

// trayItem 是右键菜单的一项；id 为 0 表示分隔线。
type trayItem struct {
	id    uintptr
	label string
}

// trayMenuItems 给出右键菜单的组成：显示主窗口 │（屏幕截图 │）退出 CaDt-DataLens。
// 屏幕截图只在宿主给了回调时才出现——平台不支持截图时不出这一项，免得点了没反应。
func trayMenuItems(opts Options) []trayItem {
	items := []trayItem{{id: menuShowID, label: "显示主窗口"}, {id: 0}}
	if opts.OnCapture != nil {
		items = append(items, trayItem{id: menuCaptureID, label: "屏幕截图"}, trayItem{id: 0})
	}
	return append(items, trayItem{id: menuQuitID, label: "退出 CaDt-DataLens"})
}

func (d Deps) logf(level string, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}
