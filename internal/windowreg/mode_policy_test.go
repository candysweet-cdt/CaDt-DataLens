package windowreg

import "testing"

func TestModePolicy(t *testing.T) {
	for _, tc := range []struct {
		mode                               Mode
		title                              string
		width, height, minWidth, minHeight int
		onTop, hidden                      bool
	}{
		{ModeMain, "CaDt-DataLens", 1280, 800, 720, 480, false, false},
		{ModeFloat, "AI 助手 · CaDt-DataLens", 560, 760, 360, 480, true, false},
		{ModeDebug, "调试控制台 · CaDt-DataLens", 780, 460, 400, 300, false, true},
		{ModeTerminal, "终端 · CaDt-DataLens", 900, 600, 480, 320, false, false},
		{ModeSettings, "设置 · CaDt-DataLens", 980, 720, 620, 460, false, false},
		{ModeMemo, "便签 · CaDt-DataLens", 400, 560, 300, 360, true, false},
		{ModeMonitor, "会话监控 · CaDt-DataLens", 560, 780, 420, 480, false, false},
		{ModeDiff, "文件对比 · CaDt-DataLens", 980, 680, 680, 440, false, false},
		{ModeLightEdit, "轻量编辑 · CaDt-DataLens", 840, 650, 450, 330, false, false},
		{ModeLight, "查看 · CaDt-DataLens", 760, 600, 460, 380, false, false},
		{ModePreview, "实时预览 · CaDt-DataLens", 680, 800, 440, 440, false, false},
	} {
		got := PolicyFor(tc.mode)
		if got.Title != tc.title || got.Width != tc.width || got.Height != tc.height || got.MinWidth != tc.minWidth || got.MinHeight != tc.minHeight || got.AlwaysOnTop != tc.onTop || got.HiddenOnTaskbar != tc.hidden {
			t.Errorf("mode %q: %+v; want %+v", tc.mode, got, tc)
		}
	}
	if PolicyFor(Mode("future")) != PolicyFor(ModeMain) {
		t.Fatal("unknown mode must inherit main defaults")
	}
}
