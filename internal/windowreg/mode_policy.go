package windowreg

// 仅用于 ModeMonitor 装配；默认独立。需要单窗回退时，在链接参数中追加
// -X datalens/internal/windowreg.monitorBootRoute=legacy，不改变绑定和持久化。
var monitorBootRoute = "standalone"

// UseStandaloneMonitorEntry 决定 ModeMonitor 的入口及其原生首次绘制策略。
func UseStandaloneMonitorEntry() bool { return monitorBootRoute == "standalone" }

// ModePolicy 供建窗、首次恢复、最大化回退共享；不持有平台句柄。
type ModePolicy struct {
	Title                        string
	Width, Height                int
	MinWidth, MinHeight          int
	AlwaysOnTop, HiddenOnTaskbar bool
	// ManualShow 为真时窗口不参与「导航完成即显示」与 8 秒兜底强显，显示时机由宿主掌握：
	// 截图遮罩要等各显示器的冻结帧都画好才统一显示，收起后隐藏保活（保活期间被兜底强显
	// 弹出来就是一次「全屏突然变黑」）。
	ManualShow bool
}

// PolicyFor 按值返回形态策略；未知形态与主窗相同。
func PolicyFor(mode Mode) ModePolicy {
	switch mode {
	case ModeFloat:
		return ModePolicy{Title: "AI 助手 · CaDt-DataLens", Width: 560, Height: 760, MinWidth: 360, MinHeight: 480, AlwaysOnTop: true}
	case ModeSettings:
		// 设置窗承载完整的设置页与模型账号编辑弹层（表单两栏 + 子卡片），默认给足尺寸：
		// 1120×780 在 1.5× 缩放的 2K 屏上仍显局促，弹层要一路滚动。Normalize 会按工作区收敛，
		// 小屏不会溢出。
		return ModePolicy{Title: "设置 · CaDt-DataLens", Width: 1380, Height: 880, MinWidth: 900, MinHeight: 600}
	case ModeDebug:
		return ModePolicy{Title: "调试控制台 · CaDt-DataLens", Width: 780, Height: 460, MinWidth: 400, MinHeight: 300, HiddenOnTaskbar: true}
	case ModeTerminal:
		return ModePolicy{Title: "终端 · CaDt-DataLens", Width: 900, Height: 600, MinWidth: 480, MinHeight: 320}
	case ModeMemo:
		return ModePolicy{Title: "便签 · CaDt-DataLens", Width: 400, Height: 560, MinWidth: 300, MinHeight: 360, AlwaysOnTop: true}
	case ModeMonitor:
		return ModePolicy{Title: "会话监控 · CaDt-DataLens", Width: 560, Height: 780, MinWidth: 420, MinHeight: 480}
	case ModeDiff:
		return ModePolicy{Title: "文件对比 · CaDt-DataLens", Width: 980, Height: 680, MinWidth: 680, MinHeight: 440}
	case ModeLightEdit:
		return ModePolicy{Title: "轻量编辑 · CaDt-DataLens", Width: 840, Height: 650, MinWidth: 450, MinHeight: 330}
	case ModeLight:
		return ModePolicy{Title: "查看 · CaDt-DataLens", Width: 760, Height: 600, MinWidth: 460, MinHeight: 380}
	case ModePreview:
		return ModePolicy{Title: "实时预览 · CaDt-DataLens", Width: 680, Height: 800, MinWidth: 440, MinHeight: 440}
	case ModeCapture:
		// 宽高只是占位：显示时由宿主按显示器原生贴屏。置顶盖住任务栏，不占任务栏按钮。
		return ModePolicy{Title: "截图 · CaDt-DataLens", Width: 1280, Height: 720, AlwaysOnTop: true, HiddenOnTaskbar: true, ManualShow: true}
	case ModePin:
		// 钉在桌面的贴图：宽高只是占位（宿主按图像的物理像素贴屏），置顶、不占任务栏；
		// 与遮罩一样由宿主掌握显示时机（页面把图取到之后才显示，免得闪一扇空窗）。
		return ModePolicy{Title: "贴图 · CaDt-DataLens", Width: 320, Height: 240, AlwaysOnTop: true, HiddenOnTaskbar: true, ManualShow: true}
	case ModeOcr:
		// 截图文字识别的结果窗：置顶（对着截图位置核对文字），普通的不透明窗口，占任务栏按钮。
		return ModePolicy{Title: "文字识别 · CaDt-DataLens", Width: 560, Height: 520, MinWidth: 360, MinHeight: 240, AlwaysOnTop: true}
	default:
		return ModePolicy{Title: "CaDt-DataLens", Width: 1280, Height: 800, MinWidth: 720, MinHeight: 480}
	}
}
