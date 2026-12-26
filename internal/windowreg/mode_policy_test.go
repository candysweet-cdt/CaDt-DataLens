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
		{ModeSettings, "设置 · CaDt-DataLens", 1380, 880, 900, 600, false, false},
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
	// 截图遮罩：置顶、不占任务栏、由宿主掌握显示时机（等各屏冻结帧画好再统一显示）。
	capture := PolicyFor(ModeCapture)
	if capture.Title != "截图 · CaDt-DataLens" || !capture.AlwaysOnTop || !capture.HiddenOnTaskbar || !capture.ManualShow {
		t.Fatalf("ModeCapture: %+v", capture)
	}
	// 钉在桌面的贴图：置顶、不占任务栏、由宿主掌握显示时机（页面把图取到之后才显示）。
	pin := PolicyFor(ModePin)
	if pin.Title != "贴图 · CaDt-DataLens" || !pin.AlwaysOnTop || !pin.HiddenOnTaskbar || !pin.ManualShow {
		t.Fatalf("ModePin: %+v", pin)
	}
	// 截图文字识别的结果窗：置顶（对着截图位置核对文字），但是普通的不透明窗口——占任务栏、导航完成即显示。
	ocr := PolicyFor(ModeOcr)
	if ocr.Title != "文字识别 · CaDt-DataLens" || !ocr.AlwaysOnTop || ocr.HiddenOnTaskbar || ocr.ManualShow {
		t.Fatalf("ModeOcr: %+v", ocr)
	}
	for _, mode := range []Mode{ModeMain, ModeFloat, ModeDebug, ModeTerminal, ModeSettings, ModeMemo, ModeMonitor, ModeDiff, ModeLightEdit, ModeLight, ModePreview, ModeOcr, Mode("future")} {
		if PolicyFor(mode).ManualShow {
			t.Errorf("mode %q 不该是 ManualShow（导航完成即显示是默认行为）", mode)
		}
	}
	if PolicyFor(Mode("future")) != PolicyFor(ModeMain) {
		t.Fatal("unknown mode must inherit main defaults")
	}
}

func TestMonitorEntryKeepsLegacyFallback(t *testing.T) {
	saved := monitorBootRoute
	t.Cleanup(func() { monitorBootRoute = saved })
	if !UseStandaloneMonitorEntry() {
		t.Fatal("monitor window should use its independent entry by default")
	}
	for _, tc := range []struct {
		route string
		want  bool
	}{
		{"standalone", true},
		{"legacy", false},
		{"", false},
		{"unknown", false},
	} {
		monitorBootRoute = tc.route
		if got := UseStandaloneMonitorEntry(); got != tc.want {
			t.Errorf("route %q: got %v, want %v", tc.route, got, tc.want)
		}
	}
}
