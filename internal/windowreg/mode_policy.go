package windowreg

// ModePolicy 供建窗、首次恢复、最大化回退共享；不持有平台句柄。
type ModePolicy struct {
	Title                        string
	Width, Height                int
	MinWidth, MinHeight          int
	AlwaysOnTop, HiddenOnTaskbar bool
}

// PolicyFor 按值返回形态策略；未知形态与主窗相同。
func PolicyFor(mode Mode) ModePolicy {
	switch mode {
	case ModeFloat:
		return ModePolicy{Title: "AI 助手 · CaDt-DataLens", Width: 560, Height: 760, MinWidth: 360, MinHeight: 480, AlwaysOnTop: true}
	case ModeSettings:
		return ModePolicy{Title: "设置 · CaDt-DataLens", Width: 980, Height: 720, MinWidth: 620, MinHeight: 460}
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
	default:
		return ModePolicy{Title: "CaDt-DataLens", Width: 1280, Height: 800, MinWidth: 720, MinHeight: 480}
	}
}
