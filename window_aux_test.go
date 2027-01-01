package main

// window_aux_test.go：辅助窗口绑定里不需要建窗的路径（原 terminal_window_test.go，
// 随 terminal_window.go 合并进 window_aux.go 后归到这里）。

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/appconfig"
	"datalens/internal/capability"
	"datalens/internal/hotkeys"
	"datalens/internal/screencap"
	"datalens/internal/toolconfig"
	"datalens/internal/windowreg"
)

// PopOutTerminal 的参数校验（不建窗的路径）：空 id / 不存在的会话都要报错，
// 不能悄悄创建一个空窗口。会话存在与否经进程级终端表（TermList）判定。
func TestPopOutTerminalValidation(t *testing.T) {
	app := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	if err := app.PopOutTerminal(nil, "   "); err == nil {
		t.Fatal("空 id 应报错")
	}
	if err := app.PopOutTerminal(nil, "no-such-term"); err == nil {
		t.Fatal("不存在的会话应报错")
	}
}

// GetStartupTermID：非终端窗口（含无窗口上下文回退主窗口）一律空串。
func TestGetStartupTermIDDefaultsEmpty(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	app := NewApp()
	if got := app.GetStartupTermID(nil); got != "" {
		t.Fatalf("GetStartupTermID(nil) = %q, want empty", got)
	}
}

// GetAuxWindowKind：无窗口上下文时回退主窗口，非辅助窗返回空串。
func TestGetAuxWindowKindDefaultsEmpty(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	app := NewApp()
	if got := app.GetAuxWindowKind(nil); got != "" {
		t.Fatalf("GetAuxWindowKind(nil) = %q, want empty", got)
	}
}

// 真实 Wails 调用上下文，不启动 GUI、导航或事件循环。
func TestStartupCallerRouting(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	app := NewApp()
	app.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain, SessionID: "primary", SettingsPane: "models"})
	app.winReg.Add(windowSpec{Name: "monitor", Mode: windowModeMonitor, SessionID: "secondary", SettingsPane: "tools", Origin: "main"})
	w := application.NewWindow(application.WebviewWindowOptions{Name: "monitor"})
	ctx := context.WithValue(context.Background(), application.WindowKey, w)
	if app.GetStartupAISession(ctx) != "secondary" || app.GetAuxWindowKind(ctx) != "monitor" || app.ConsumeStartupSettings(ctx) != "tools" {
		t.Fatal("monitor lost its startup context")
	}
	if app.GetStartupAISession(nil) != "primary" || app.GetStartupMonitorSession(nil) != nil || app.ConsumeStartupSettings(nil) != "models" {
		t.Fatal("primary window was affected by monitor")
	}
	app.winReg.Remove("monitor")
	if app.GetStartupAISession(ctx) != "primary" || app.ConsumeStartupSettings(ctx) != "" {
		t.Fatal("closed caller did not fall back to primary")
	}
}

func TestSettingsSingleFilePreference(t *testing.T) {
	root := t.TempDir()
	for _, key := range []string{"AppData", "XDG_CONFIG_HOME", "HOME"} {
		t.Setenv(key, root)
	}
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	for _, tc := range []struct {
		mode windowreg.Mode
		want bool
	}{
		{windowreg.ModeSettings, true},
		{windowreg.ModeMain, true},
		{windowreg.ModeLightEdit, false},
		{windowreg.ModeMemo, false},
	} {
		name := string(tc.mode)
		w := application.NewWindow(application.WebviewWindowOptions{Name: name})
		ctx := context.WithValue(context.Background(), application.WindowKey, w)
		a.winReg.Add(windowSpec{Name: name, Mode: tc.mode}).SetWindow(w)
		writeErr := a.SetSingleFileLaunchMode(ctx, "light")
		got, readErr := a.GetSingleFileLaunchMode(ctx)
		if (writeErr == nil) != tc.want || (readErr == nil) != tc.want || tc.want && got != "light" {
			t.Fatalf("%s: write=%v read=%v mode=%q", name, writeErr, readErr, got)
		}
		if tc.mode == windowreg.ModeSettings {
			if _, err := a.lightCaller(ctx, windowreg.ModeMain); err == nil {
				t.Fatal("设置窗不应获得主窗文件操作权限")
			}
		}
	}
}

func TestLightEditorRequiresRegisteredCaller(t *testing.T) {
	a := &App{}
	if err := a.OpenLightEditor(context.Background(), "dummy"); err == nil {
		t.Fatal("unregistered caller opened window")
	}
	for _, op := range []string{"boot", "edit", "save", "discard-commit", "copy", "approve", "full"} {
		if r, err := a.LightEditor(context.Background(), op, 1, 1, "unused"); err == nil || r != nil {
			t.Fatal("unregistered caller accepted", op)
		}
	}
}

// ---- 屏幕截图宿主（window_aux.go）----

// actionAvailable：唯一受平台限制的是截图动作，其可用性跟 screencap 平台实现一致。
func TestActionAvailableMatchesScreencapSupport(t *testing.T) {
	if got, want := actionAvailable(hotkeys.ActionCapture), screencap.NativePlatform() != nil; got != want {
		t.Fatalf("截图动作可用性应与 screencap 平台一致：got %v want %v", got, want)
	}
	for _, a := range hotkeys.AllActions() {
		if a.ID == hotkeys.ActionCapture {
			continue
		}
		if !actionAvailable(a.ID) {
			t.Fatalf("非截图动作应可用：%s", a.ID)
		}
	}
}

// captureSettings：读 config.json 的 capture 段（保存 / 复制）与统一热键配置（截图快捷键）。
// 旧行为里「与 AI 浮窗热键撞车回落默认」已改为由统一热键引擎标记冲突（见 internal/hotkeys）。
func TestCaptureSettingsReadConfigAndUnifiedHotkey(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	if got := captureSettings(); got != screencap.DefaultSettings() {
		t.Fatalf("没有 capture 段应为默认值：%+v", got)
	}
	// 手写的 capture 段只写了热键：enabled 没写就是开启（默认），不能被读成关闭。
	if err := appconfig.Update(func(c *appconfig.Config) {
		c.Capture = &appconfig.Capture{Hotkey: " alt + ctrl + q "}
	}); err != nil {
		t.Fatal(err)
	}
	if got := captureSettings(); !got.Enabled || got.Hotkey != "Ctrl+Alt+Q" {
		t.Fatalf("漏写 enabled 的 capture 段应按开启处理：%+v", got)
	}
	enabled := true
	if err := appconfig.Update(func(c *appconfig.Config) {
		c.Capture = &appconfig.Capture{Enabled: &enabled, Hotkey: " alt + ctrl + q ", SaveDir: ` D:\shots `, CopyOnSave: true}
	}); err != nil {
		t.Fatal(err)
	}
	if got := captureSettings(); !got.Enabled || got.Hotkey != "Ctrl+Alt+Q" || got.SaveDir != `D:\shots` || !got.CopyOnSave {
		t.Fatalf("capture 段应被读出并归一：%+v", got)
	}
	// 与其它全局热键相同的组合键不再静默改键：原样交给统一热键引擎，由它标冲突。
	aiDefault := hotkeys.DefaultAccel(hotkeys.ActionAIFloat)
	if err := appconfig.Update(func(c *appconfig.Config) { c.Capture.Hotkey = aiDefault }); err != nil {
		t.Fatal(err)
	}
	if got := captureSettings(); got.Hotkey != aiDefault || !got.Enabled {
		t.Fatalf("撞车应保留用户键并由统一热键引擎标记冲突：%+v", got)
	}
	disabled := false
	if err := appconfig.Update(func(c *appconfig.Config) { c.Capture.Enabled = &disabled }); err != nil {
		t.Fatal(err)
	}
	if captureSettings().Enabled {
		t.Fatal("关掉开关后不应再启用截图热键")
	}
}

// 设置页保存的截图设置（含「文字识别用哪家」）落进 capture 段并能读回；之后改热键不动它们。
func TestSaveCaptureSettingsRoundTrip(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	if err := saveCaptureSettings(screencap.SaveOptions{SaveDir: `D:\shots`, CopyOnSave: true, OCRChoice: " backend-2 "}); err != nil {
		t.Fatal(err)
	}
	got := captureSettings()
	if got.SaveDir != `D:\shots` || !got.CopyOnSave || got.RememberSelection || got.OCRChoice != "backend-2" {
		t.Fatalf("保存后应能读回（后端名已去空白、记住选区缺省关）：%+v", got)
	}
	if err := saveGlobalHotkeySettings(hotkeys.Settings{Enabled: true, Bindings: map[string]string{hotkeys.ActionCapture: "Ctrl+Shift+X"}}); err != nil {
		t.Fatal(err)
	}
	if got := captureSettings(); got.OCRChoice != "backend-2" || got.SaveDir != `D:\shots` || got.Hotkey != "Ctrl+Shift+X" {
		t.Fatalf("改热键不该动截图的其它设置：%+v", got)
	}
}

// captureOCRInfo：候选与落定的后端来自外部工具的 ocr 槽（指名的那家不在槽里就落到第一家）；
// 拿不到 MCP 管理器时总开关视为关——可读名为空（工具条不出「文字识别」），候选照列。
func TestCaptureOCRInfoListsSlotBackends(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	cfg := toolconfig.Default()
	// 后端指向的来源与工具得是勾选过的，否则配置归一时会被丢掉（与 external tools 页的校验同口径）。
	cfg.Sources = map[string]toolconfig.Source{
		"bridge": {Transport: "stdio", Command: "datalens", EnabledTools: []string{"ocr"}},
		"local":  {Transport: "stdio", Command: "powershell", EnabledTools: []string{"ocr_windows"}},
	}
	cfg.Capabilities["ocr"] = toolconfig.CapabilitySlot{Backends: []toolconfig.Backend{
		{Name: "backend-1", Source: "bridge", Tool: "ocr"}, {Name: "backend-2", Source: "local", Tool: "ocr_windows"}}}
	a := NewApp()
	a.capability = capability.New(capability.Deps{
		Logf:      func(string, ...any) {},
		ReadConfig: func() (toolconfig.Config, error) { return cfg, nil },
		Tools:     func() ([]capability.Tool, error) { return nil, nil },
		Call:      func(context.Context, string, json.RawMessage) (string, error) { return "", nil },
	})
	info := a.captureOCRInfo("backend-2")
	if info.Choice != "backend-2" || len(info.Backends) != 2 || info.Backends[0].Label != "bridge/ocr" || info.Backends[1].Label != "local/ocr_windows" {
		t.Fatalf("候选与选中项应来自 ocr 槽：%+v", info)
	}
	if info.Label != "" {
		t.Fatalf("拿不到 MCP 管理器时总开关视为关，可读名应为空：%q", info.Label)
	}
	for _, prefer := range []string{"", "ghost", "  "} {
		if got := a.captureOCRInfo(prefer); got.Choice != "backend-1" {
			t.Fatalf("prefer=%q 应落到槽里的第一家：%+v", prefer, got)
		}
	}
	if got := a.captureOCRInfo("backend-1"); len(got.Backends) != 2 || got.Backends[1].Name != "backend-2" {
		t.Fatalf("候选顺序应与槽内一致：%+v", got)
	}
}

// 统一热键配置与 capture 段的读写往返：截图动作回写 capture 段，其余写 globalHotkeys。
func TestGlobalHotkeySettingsRoundTrip(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	initial := globalHotkeySettings()
	if !initial.Enabled || hotkeys.Binding(initial, hotkeys.ActionCapture) != screencap.DefaultHotkey {
		t.Fatalf("缺省配置应为开启 + 默认截图键：%+v", initial)
	}
	aiKey := "Ctrl+Alt+Q"
	captureKey := "Ctrl+Shift+X"
	if err := saveGlobalHotkeySettings(hotkeys.Settings{
		Enabled: false,
		Bindings: map[string]string{
			hotkeys.ActionAIFloat:  aiKey,
			hotkeys.ActionCapture:  captureKey,
			hotkeys.ActionTerminal: "",
		},
	}); err != nil {
		t.Fatal(err)
	}
	cfg := appconfig.Read()
	if cfg.GlobalHotkeys == nil || cfg.GlobalHotkeys.Enabled == nil || *cfg.GlobalHotkeys.Enabled {
		t.Fatalf("globalHotkeys.enabled 应写为 false：%+v", cfg.GlobalHotkeys)
	}
	if cfg.GlobalHotkeys.Bindings[hotkeys.ActionAIFloat] != aiKey {
		t.Fatalf("AI 浮窗覆盖键未写入：%+v", cfg.GlobalHotkeys.Bindings)
	}
	if _, exists := cfg.GlobalHotkeys.Bindings[hotkeys.ActionCapture]; exists {
		t.Fatalf("截图动作不应写进 globalHotkeys.bindings：%+v", cfg.GlobalHotkeys.Bindings)
	}
	if cfg.Capture == nil || cfg.Capture.Hotkey != captureKey || cfg.Capture.Enabled == nil || !*cfg.Capture.Enabled {
		t.Fatalf("截图动作应回写 capture 段：%+v", cfg.Capture)
	}
	loaded := globalHotkeySettings()
	if loaded.Enabled || hotkeys.Binding(loaded, hotkeys.ActionAIFloat) != aiKey ||
		hotkeys.Binding(loaded, hotkeys.ActionCapture) != captureKey ||
		hotkeys.Binding(loaded, hotkeys.ActionTerminal) != "" {
		t.Fatalf("读回的统一配置不对：%+v", loaded)
	}
	// 清除截图热键：回写 capture.enabled=false 且 hotkey 为空。
	if err := saveGlobalHotkeySettings(hotkeys.Settings{
		Enabled:  true,
		Bindings: map[string]string{hotkeys.ActionCapture: ""},
	}); err != nil {
		t.Fatal(err)
	}
	if got := captureSettings(); got.Enabled || got.Hotkey != "" {
		t.Fatalf("清除截图热键后不应再启用：%+v", got)
	}
	// 恢复默认（bindings 清空、截图动作缺项）：截图键回到默认并启用。
	if err := saveGlobalHotkeySettings(hotkeys.Settings{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if got := captureSettings(); !got.Enabled || got.Hotkey != screencap.DefaultHotkey {
		t.Fatalf("恢复默认后截图键应回到默认：%+v", got)
	}
}

// 无 Wails 运行时（测试环境）下绑定面也能返回视图：标记为不支持，不报错、不改配置。
func TestGetGlobalHotkeysWithoutRuntime(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	app := NewApp()
	view := app.GetGlobalHotkeys()
	if view == nil || view.Supported || len(view.Items) != len(hotkeys.AllActions()) {
		t.Fatalf("默认视图不对：%+v", view)
	}
	for _, item := range view.Items {
		if item.Registered || item.Error != "" || item.Accel == "" {
			t.Fatalf("不支持平台不应有注册状态或错误：%+v", item)
		}
	}
	// 设置非法快捷键应被拒绝且不落盘。
	if _, err := app.SetGlobalHotkey(hotkeys.ActionAIFloat, "X"); err == nil {
		t.Fatal("非法快捷键应报错")
	}
	if cfg := appconfig.Read(); cfg.GlobalHotkeys != nil {
		t.Fatalf("被拒绝的修改不应落盘：%+v", cfg.GlobalHotkeys)
	}
}

// fakeCapturePlatform 是根壳测试用的最小屏幕：一块 4×4 的显示器，抓屏给一张空帧。
// 接口的方法全部显式实现：嵌一个空接口当兜底的话，Begin 走到 CursorPosition 就是空指针崩溃。
type fakeCapturePlatform struct{}

func (fakeCapturePlatform) Monitors() ([]screencap.Monitor, error) {
	return []screencap.Monitor{{Device: `\\.\DISPLAY9`, Width: 4, Height: 4, Primary: true}}, nil
}

func (fakeCapturePlatform) Grab(m screencap.Monitor, _ []byte) (screencap.Frame, error) {
	return screencap.Frame{Pix: make([]byte, m.Width*m.Height*4), Width: m.Width, Height: m.Height}, nil
}

func (fakeCapturePlatform) CursorPosition() (int, int, error) { return 2, 2, nil }

func (fakeCapturePlatform) RegionAt(x, y int, _ func(hwnd uintptr) bool) (screencap.Rect, bool) {
	return screencap.Rect{}, false
}

func (fakeCapturePlatform) DefaultSaveDir() string { return "" }

// blockingCapturePlatform 卡在枚举显示器上：让第一轮截图停在「已开始、还没对账」的半途，
// 相当于冷启动建窗 / 抓帧耗时的那段时间。
type blockingCapturePlatform struct {
	fakeCapturePlatform
	entered chan struct{}
	release chan struct{}
}

func (p blockingCapturePlatform) Monitors() ([]screencap.Monitor, error) {
	close(p.entered)
	<-p.release
	return nil, errors.New("测试：放行后失败")
}

// 连按热键：截图进行中再触发必须被入口闸挡住——不能开新轮次，更不能把第一轮的看护标志清掉
// （此前第二下的 Begin 报 ErrBusy 后无条件清 awaiting，第一轮的 12 秒看护就此失效，
// 某扇页面起不来时会话永久悬挂，热键与菜单从此只报 ErrBusy）。
func TestScreenCaptureStartIgnoresRepeatTrigger(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	platform := blockingCapturePlatform{entered: make(chan struct{}), release: make(chan struct{})}
	svc, engine := screencap.New(screencap.Deps{
		Logf: func(string, string, ...any) {}, Platform: platform,
		CallerName: func(context.Context) string { return "" }, EmitFrame: func(string, screencap.CaptureFrameInfo) {},
		EmitOwner:           func(screencap.CaptureOwnerInfo) {},
		LoadSettings:        func() screencap.Settings { return screencap.DefaultSettings() },
		ClipboardWriteImage: func([]byte) error { return nil },
		SaveDialog:          func(context.Context, string) (string, error) { return "", nil },
		SessionEnded:        func() {}, OverlaysReady: func() {},
	})
	a := &App{winReg: windowreg.New[*application.WebviewWindow](), screencapService: svc, screenCap: engine}
	// 模拟预热正在占用窗口操作锁，UI 热键回调应先返回，由后台等待预热。
	// 先前超时的窗口必须在下一轮抓帧前摘掉，不能让它反复阻塞整轮。
	engine.Attach("capture", "stalled", screencap.Monitor{Device: "stalled"})
	a.capture.stalled.Store(true)
	a.capture.idleMu.Lock()
	returned := make(chan struct{})
	go func() {
		a.startScreenCapture()
		close(returned)
	}()
	select {
	case <-returned:
		if !a.capture.awaiting.Load() || !engine.Idle() {
			t.Error("预热期间触发应先占入口，不能提前抓帧")
		}
	case <-time.After(2 * time.Second):
		t.Error("预热阻塞了热键回调")
	}
	a.capture.idleMu.Unlock()
	<-platform.entered
	if len(engine.Overlays()) != 0 || a.capture.stalled.Load() {
		t.Error("超时后仍复用了失去响应的窗口")
	}
	a.startScreenCapture() // 连按：第一轮还在抓帧
	a.startScreenCapture()
	if got := a.capture.seq.Load(); got != 1 {
		t.Fatalf("连按不应开新轮次：seq = %d，期望 1", got)
	}
	if !a.capture.awaiting.Load() {
		t.Fatal("连按把第一轮的看护标志清掉了")
	}
	// 收尾：放行后 Begin 失败，本轮应回到空闲（看护标志清零、引擎无会话）。
	_ = engine.Dismiss()
	close(platform.release)
	deadline := time.Now().Add(2 * time.Second)
	for a.capture.awaiting.Load() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if a.capture.awaiting.Load() || !engine.Idle() {
		t.Fatalf("失败的一轮应回到空闲：awaiting=%v idle=%v", a.capture.awaiting.Load(), engine.Idle())
	}
}

// ScreenCaptureStart：没有引擎、或上一轮还没收起时，都不能再起一轮。
func TestScreenCaptureStartGuards(t *testing.T) {
	if err := (&App{}).ScreenCaptureStart(); !errors.Is(err, screencap.ErrUnsupported) {
		t.Fatalf("没有引擎应报不支持，实际 %v", err)
	}
	svc, engine := screencap.New(screencap.Deps{
		Logf: func(string, string, ...any) {}, Platform: fakeCapturePlatform{},
		CallerName: func(context.Context) string { return "" }, EmitFrame: func(string, screencap.CaptureFrameInfo) {},
		EmitOwner:           func(screencap.CaptureOwnerInfo) {},
		LoadSettings:        func() screencap.Settings { return screencap.DefaultSettings() },
		ClipboardWriteImage: func([]byte) error { return nil },
		SaveDialog:          func(context.Context, string) (string, error) { return "", nil },
		SessionEnded:        func() {}, OverlaysReady: func() {},
	})
	a := &App{winReg: windowreg.New[*application.WebviewWindow](), screencapService: svc, screenCap: engine}
	if _, err := engine.Begin(); err != nil {
		t.Fatal(err)
	}
	if err := a.ScreenCaptureStart(); !errors.Is(err, screencap.ErrBusy) {
		t.Fatalf("上一轮未收起应 ErrBusy，实际 %v", err)
	}
}

// 保活的截图遮罩与钉在桌面的贴图不是用户可切换的窗口：快速切换列表里不该出现「窗口 capture」，
// 也不能按名字把它聚焦出来（它平时是隐藏的）。
func TestWindowListAndFocusSkipCaptureOverlays(t *testing.T) {
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	a.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain})
	a.winReg.Add(windowSpec{Name: "float", Mode: windowModeFloat})
	a.winReg.Add(windowSpec{Name: "capture", Mode: windowreg.ModeCapture})
	a.winReg.Add(windowSpec{Name: "capture-2", Mode: windowreg.ModeCapture})
	a.winReg.Add(windowSpec{Name: "pin", Mode: windowreg.ModePin, PinImage: "pinabc"})
	var names []string
	for _, item := range a.WindowList(nil) {
		names = append(names, item["name"])
	}
	slices.Sort(names)
	if len(names) != 2 || names[0] != "float" || names[1] != "main" {
		t.Fatalf("窗口列表应只有 main 与 float，实际 %v", names)
	}
	if ok, err := a.WindowFocusByName(context.Background(), "capture"); err != nil || ok {
		t.Fatalf("不该能聚焦截图遮罩：ok %v err %v", ok, err)
	}
	if ok, err := a.WindowFocusByName(context.Background(), "pin"); err != nil || ok {
		t.Fatalf("不该能聚焦贴图窗：ok %v err %v", ok, err)
	}
	if !isDesktopOverlay(a.winReg.Get("pin")) || !isDesktopOverlay(a.winReg.Get("capture")) || isDesktopOverlay(a.winReg.Get("main")) {
		t.Fatal("isDesktopOverlay 只该认截图遮罩与贴图")
	}
}

func TestSettingsOwnerDestinationRejectsWrongWindowAndStaleRoute(t *testing.T) {
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	ctx := func(name string, mode windowreg.Mode, origin string) (context.Context, *windowState) {
		w := application.NewWindow(application.WebviewWindowOptions{Name: name})
		st := a.winReg.Add(windowSpec{Name: name, Mode: mode, Origin: origin})
		st.SetWindow(w)
		return context.WithValue(context.Background(), application.WindowKey, w), st
	}
	main, first := ctx("main", windowreg.ModeMain, "")
	_, second := ctx("secondary", windowreg.ModeMain, "")
	second.SetWorkspace("/fixture/next")
	settings, state := ctx("settings", windowreg.ModeSettings, "main")
	alias := "plugins-market-offline-voice-input"
	assertTarget := func(request string, want *windowState) {
		t.Helper()
		target, destination, err := a.resolveSettingsOwnerDestination(settings, request)
		if err != nil || target != want || destination != alias {
			t.Fatalf("%q: wrong target or destination %q: %v", request, destination, err)
		}
	}
	assertTarget(alias+":0", first)
	for _, tc := range []struct {
		ctx     context.Context
		request string
	}{
		{main, alias + ":0"}, {nil, alias + ":0"}, {settings, "plugins"}, {settings, alias}, {settings, "open-cmd:0"},
		{settings, "plugins-market-https://example.test:0"}, {settings, alias + ":00"},
		{settings, "plugins:0:0"}, {settings, "plugin-unregistered"},
	} {
		if target, _, err := a.resolveSettingsOwnerDestination(tc.ctx, tc.request); target != nil || err == nil {
			t.Errorf("accepted %q for a wrong target/caller", tc.request)
		}
	}
	state.SetSettingsRoute("secondary", "/fixture/next", "models", "", second)
	if target, _, err := a.resolveSettingsOwnerDestination(settings, alias+":0"); target != nil || err == nil {
		t.Fatal("an old renderer action reached the new owner")
	}
	assertTarget(alias+":1", second)
	second.SetWorkspace("/fixture/different")
	if target, _, err := a.resolveSettingsOwnerDestination(settings, alias+":1"); target != nil || err == nil {
		t.Fatal("wrong workspace accepted")
	}
	second.SetWorkspace("/fixture/next")
	if !state.HideSettings() {
		t.Fatal("expected settings to hide")
	}
	if target, _, err := a.resolveSettingsOwnerDestination(settings, alias+":1"); target != nil || err == nil {
		t.Fatal("hidden route accepted")
	}
	state.SetSettingsRoute("secondary", "/fixture/next", "models", "", second)
	assertTarget(alias+":3", second)
	a.winReg.Remove("secondary")
	_, _ = ctx("secondary", windowreg.ModeMain, "") // same-name replacement is not the original owner
	if target, _, err := a.resolveSettingsOwnerDestination(settings, alias+":3"); target != nil || err == nil {
		t.Fatal("owner-free destination must not fall back to primary")
	}
}

func TestSettingsDirectoryHideOnly(t *testing.T) {
	type ctxState struct {
		ctx   context.Context
		state *windowState
	}
	fixture := func(t *testing.T) (*App, ctxState, ctxState, ctxState) {
		a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
		t.Cleanup(func() {
			a.settingsOpenMu.Lock()
			a.settingsDirectory.clear()
			a.settingsOpenMu.Unlock()
		})
		win := func(name string, mode windowreg.Mode, root string) ctxState {
			w := application.NewWindow(application.WebviewWindowOptions{Name: name})
			st := a.winReg.Add(windowSpec{Name: name, Mode: mode, Workspace: root})
			st.SetWindow(w)
			return ctxState{context.WithValue(context.Background(), application.WindowKey, w), st}
		}
		first, second, settings := win("A", windowModeMain, "/A"), win("B", windowModeMain, "/B"), win("settings", windowreg.ModeSettings, "")
		settings.state.SetSettingsRoute(first.state.Name(), first.state.Workspace(), "app-pages", "", first.state)
		return a, first, second, settings
	}

	now := time.Now()
	for _, tc := range []string{"correct once", "rebind before claim", "same owner new route", "rebind after claim",
		"rebind before native", "last main gone", "actual owner replaced", "wrong sender", "expired", "native lock busy",
		"negative render", "busy next click", "failed native hide", "dirty settings", "wrong stage", "expiry old does not free new", "hidden notification current only", "hidden notification same owner new presentation", "blank per-workspace"} {
		t.Run(tc, func(t *testing.T) {
			a, owner, other, settings := fixture(t)
			request := func(page string) string {
				return page + ":" + strconv.FormatUint(settings.state.Startup().SettingsGeneration, 10)
			}
			if _, err := a.prepareSettingsDirectory(settings.ctx, request("run-selftest-go"), now); err == nil {
				t.Fatal("directory accepted a non-directory capability")
			}
			ticket, err := a.prepareSettingsDirectory(settings.ctx, request("external-tools"), now)
			if err != nil {
				t.Fatal(err)
			}
			rebind := func(to ctxState) {
				settings.state.SetSettingsRoute(to.state.Name(), to.state.Workspace(), "app-pages", "", to.state)
			}
			vote := func(stage string) bool {
				return a.acceptSettingsDirectoryReceipt(owner.ctx, ticket.id, stage, now) == ticket
			}
			claimAndMount := func() {
				t.Helper()
				if !vote("claim") || !vote("mounted") {
					t.Fatal("expected to admit original owner")
				}
			}
			calls, nativeResult := 0, true
			native := func(w *application.WebviewWindow) bool {
				if w != settings.state.Window() {
					t.Fatal("wrong settings target")
				}
				calls++
				return nativeResult
			}
			expected, expectedCalls := false, 0
			switch tc {
			case "blank per-workspace":
				owner.state.SetWorkspace("")
				rebind(owner)
				if rejected, err := a.prepareSettingsDirectory(settings.ctx, request("patches"), now); err == nil || rejected != nil {
					t.Fatal("blank workspace dispatched a per-workspace page")
				}
			case "hidden notification current only", "hidden notification same owner new presentation":
				claimAndMount()
				if vote("hidden") {
					t.Fatal("physical hide not yet committed")
				}
				beforeHideDeadline := ticket.expires
				if !a.commitSettingsDirectoryHide(ticket, now.Add(time.Second), native) {
					t.Fatal("expected physical hide")
				}
				a.expireSettingsDirectory(ticket, beforeHideDeadline)
				if !settings.state.SettingsHidden() || calls != 1 ||
					a.acceptSettingsDirectoryReceipt(other.ctx, ticket.id, "hidden", now) != nil {
					t.Fatal("incorrect settings hide or unrelated read")
				}
				if tc == "hidden notification same owner new presentation" {
					rebind(owner)
					if vote("hidden") {
						t.Fatal("old hide authorized notification for reopened settings")
					}
				} else if !vote("hidden") || vote("hidden") {
					t.Fatal("expected exactly one proven hide for the original owner")
				}
				return
			case "correct once":
				if vote("mounted") || a.acceptSettingsDirectoryReceipt(other.ctx, ticket.id, "claim", now) != nil {
					t.Fatal("unticketed or other-window action")
				}
				claimAndMount()
				if vote("claim") || vote("mounted") {
					t.Fatal("receipt stage accepted twice")
				}
				expected, expectedCalls = true, 1
			case "rebind before claim", "same owner new route":
				if tc == "same owner new route" {
					rebind(owner)
				} else {
					rebind(other)
				}
				if vote("claim") {
					t.Fatal("old queued event authorized mount")
				}
			case "rebind after claim":
				if !vote("claim") {
					t.Fatal("setup")
				}
				rebind(other)
				if vote("mounted") {
					t.Fatal("old mount authorized hide")
				}
			case "rebind before native":
				claimAndMount()
				rebind(other)
			case "last main gone":
				claimAndMount()
				a.winReg.Remove(owner.state.Name())
				a.winReg.Remove(other.state.Name())
			case "actual owner replaced":
				a.winReg.Remove(owner.state.Name())
				newOwner := a.winReg.Add(windowSpec{Name: owner.state.Name(), Mode: windowModeMain, Workspace: owner.state.Workspace()})
				w := application.NewWindow(application.WebviewWindowOptions{Name: owner.state.Name()})
				newOwner.SetWindow(w)
				newCtx := context.WithValue(context.Background(), application.WindowKey, w)
				if a.acceptSettingsDirectoryReceipt(newCtx, ticket.id, "claim", now) != nil || vote("claim") {
					t.Fatal("sender label reuse authorized a stale tab")
				}
			case "wrong sender":
				if a.acceptSettingsDirectoryReceipt(settings.ctx, ticket.id, "claim", now) != nil ||
					a.acceptSettingsDirectoryReceipt(other.ctx, ticket.id, "claim", now) != nil {
					t.Fatal("non-owner claimed")
				}
			case "expired":
				claimAndMount()
				if a.commitSettingsDirectoryHide(ticket, ticket.expires, native) {
					t.Fatal("late GUI callback hid a window")
				}
				return
			case "native lock busy":
				claimAndMount()
				a.settingsOpenMu.Lock()
				got := a.commitSettingsDirectoryHide(ticket, now, native)
				a.settingsOpenMu.Unlock()
				if got || calls != 0 || settings.state.SettingsHidden() {
					t.Fatal("busy GUI affected the window")
				}
				return
			case "negative render":
				if !vote("claim") || !vote("failed") || vote("mounted") {
					t.Fatal("render failure was not terminal")
				}
			case "busy next click":
				for range 32 {
					if _, err := a.prepareSettingsDirectory(settings.ctx, request("agents"), now); err == nil {
						t.Fatal("repeated clicks appended work")
					}
				}
				claimAndMount()
				expected, expectedCalls = true, 1
			case "failed native hide":
				claimAndMount()
				nativeResult, expectedCalls = false, 1
			case "dirty settings":
				claimAndMount()
				settings.state.SetDirty(true)
			case "wrong stage":
				if vote("anything") || vote("mounted") || vote("failed") {
					t.Fatal("out-of-order receipt accepted")
				}
			case "expiry old does not free new":
				rebind(other)
				newer, err := a.prepareSettingsDirectory(settings.ctx, request("agents"), now)
				if err != nil {
					t.Fatal(err)
				}
				a.expireSettingsDirectory(ticket, ticket.expires)
				if a.settingsDirectory.active != newer {
					t.Fatal("old expiration lost new ticket")
				}
				a.expireSettingsDirectory(newer, newer.expires)
				if a.settingsDirectory.active != nil || a.settingsDirectory.timer != nil {
					t.Fatal("expiration retained window references")
				}
			}
			if got := a.commitSettingsDirectoryHide(ticket, now, native); got != expected {
				t.Fatalf("hide=%v want %v", got, expected)
			}
			if a.commitSettingsDirectoryHide(ticket, now, native) ||
				calls != expectedCalls || settings.state.SettingsHidden() != expected ||
				settings.state.ForceClosed() || a.quitRequested.Load() {
				t.Fatal("unexpected visibility, duplicate hide or exit")
			}
			if tc == "failed native hide" {
				route := settings.state.Startup()
				if route.Origin != owner.state.Name() || route.SettingsGeneration <= ticket.generation {
					t.Fatal("native failure did not restore the same source under a new generation")
				}
			}
		})
	}
}

func TestSettingsOwnerPageReceiptTicket(t *testing.T) {
	type ctxState struct {
		ctx   context.Context
		state *windowState
	}
	win := func(a *App, name string, mode windowreg.Mode, root string) ctxState {
		w := application.NewWindow(application.WebviewWindowOptions{Name: name})
		st := a.winReg.Add(windowSpec{Name: name, Mode: mode, Workspace: root})
		st.SetWindow(w)
		return ctxState{context.WithValue(context.Background(), application.WindowKey, w), st}
	}
	newFixture := func(t *testing.T) (*App, ctxState, ctxState) {
		a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
		t.Cleanup(func() {
			a.settingsOpenMu.Lock()
			a.settingsOwnerPage.active = nil
			a.settingsOpenMu.Unlock()
		})
		owner := win(a, "main", windowModeMain, "/workspace")
		settings := win(a, "settings", windowreg.ModeSettings, "/workspace")
		settings.state.SetSettingsRoute(owner.state.Name(), owner.state.Workspace(), "models", "", owner.state)
		return a, owner, settings
	}
	request := func(settings ctxState) string {
		return "external-tools:" + strconv.FormatUint(settings.state.Startup().SettingsGeneration, 10)
	}
	reserve := func(a *App, ctx context.Context, req string, now time.Time) (*settingsOwnerPageTicket, error) {
		a.settingsOpenMu.Lock()
		defer a.settingsOpenMu.Unlock()
		return a.reserveSettingsOwnerPageLocked(ctx, req, now)
	}

	t.Run("only matching live owner receipt opens", func(t *testing.T) {
		a, owner, settings := newFixture(t)
		now := time.Now()
		ticket, err := reserve(a, settings.ctx, request(settings), now)
		if err != nil {
			t.Fatal(err)
		}
		if ticket.destination != "external-tools" || ticket.ownerView != owner.state.Window() {
			t.Fatalf("unexpected ticket: %+v", ticket)
		}
		if _, err := reserve(a, settings.ctx, request(settings), now); err == nil {
			t.Fatal("second reserve while active must be busy")
		}
		if got := a.acceptSettingsOwnerPageReceipt(settings.ctx, ticket.id, "opened", now); got != nil {
			t.Fatal("settings caller must not be able to forge owner receipt")
		}
		if got := a.acceptSettingsOwnerPageReceipt(owner.ctx, ticket.id, "bogus", now); got != nil {
			t.Fatal("unknown status must be rejected")
		}
		if got := a.acceptSettingsOwnerPageReceipt(owner.ctx, ticket.id, "opened", now); got != ticket {
			t.Fatal("authentic owner receipt must be accepted once")
		}
		select {
		case status := <-ticket.done:
			if status != "opened" {
				t.Fatalf("status = %q", status)
			}
		default:
			t.Fatal("accepted receipt must notify waiter")
		}
		if got := a.acceptSettingsOwnerPageReceipt(owner.ctx, ticket.id, "opened", now); got != nil {
			t.Fatal("duplicate receipt must be rejected")
		}
	})

	t.Run("stale generation rejects late receipt", func(t *testing.T) {
		a, owner, settings := newFixture(t)
		now := time.Now()
		ticket, err := reserve(a, settings.ctx, request(settings), now)
		if err != nil {
			t.Fatal(err)
		}
		settings.state.SetSettingsRoute(owner.state.Name(), owner.state.Workspace(), "models", "", owner.state)
		if got := a.acceptSettingsOwnerPageReceipt(owner.ctx, ticket.id, "opened", now); got != nil {
			t.Fatal("receipt for old generation must be rejected")
		}
		a.clearSettingsOwnerPageTicket(ticket)
		if got := a.acceptSettingsOwnerPageReceipt(owner.ctx, ticket.id, "opened", now); got != nil {
			t.Fatal("late receipt after timeout/clear must be rejected")
		}
	})

	t.Run("same-name owner replacement rejects receipt", func(t *testing.T) {
		a, owner, settings := newFixture(t)
		now := time.Now()
		ticket, err := reserve(a, settings.ctx, request(settings), now)
		if err != nil {
			t.Fatal(err)
		}
		a.winReg.Remove(owner.state.Name())
		_ = win(a, "main", windowModeMain, "/workspace")
		if got := a.acceptSettingsOwnerPageReceipt(owner.ctx, ticket.id, "opened", now); got != nil {
			t.Fatal("original window object must not be accepted after replacement")
		}
	})

	t.Run("expired then failed completion", func(t *testing.T) {
		a, owner, settings := newFixture(t)
		now := time.Now()
		ticket, err := reserve(a, settings.ctx, request(settings), now)
		if err != nil {
			t.Fatal(err)
		}
		if got := a.acceptSettingsOwnerPageReceipt(owner.ctx, ticket.id, "opened", now.Add(settingsOwnerPageWait+time.Millisecond)); got != nil {
			t.Fatal("expired receipt must be rejected")
		}
		if got := a.acceptSettingsOwnerPageReceipt(owner.ctx, ticket.id, "failed", now); got != ticket {
			t.Fatal("failed receipt should complete ticket")
		}
	})
}

func TestSettingsReadTargetGuards(t *testing.T) {
	type ctxState struct {
		ctx   context.Context
		state *windowState
	}
	mk := func(a *App, name string, mode windowreg.Mode, root string) ctxState {
		w := application.NewWindow(application.WebviewWindowOptions{Name: name})
		st := a.winReg.Add(windowSpec{Name: name, Mode: mode, Workspace: root})
		st.SetWindow(w)
		return ctxState{context.WithValue(context.Background(), application.WindowKey, w), st}
	}
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	ws := filepath.Join(t.TempDir(), "workspace")
	wsOther := filepath.Join(t.TempDir(), "other")
	owner := mk(a, "main", windowModeMain, ws)
	other := mk(a, "other", windowModeMain, wsOther)
	settings := mk(a, "settings", windowreg.ModeSettings, ws)
	settings.state.SetSettingsRoute(owner.state.Name(), owner.state.Workspace(), "models", "", owner.state)
	gen := strconv.FormatUint(settings.state.Startup().SettingsGeneration, 10)
	cur, err := strconv.ParseUint(gen, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	staleGen := strconv.FormatUint(cur+1, 10)

	if _, err := a.resolveSettingsReadTarget(settings.ctx, gen); err != nil {
		t.Fatalf("valid route rejected: %v", err)
	}
	for _, tc := range []struct {
		name string
		ctx  context.Context
		gen  string
	}{
		{"no caller", context.Background(), gen},
		{"main caller", owner.ctx, gen},
		{"empty generation", settings.ctx, ""},
		{"non numeric generation", settings.ctx, "1x"},
		{"stale generation", settings.ctx, staleGen},
		{"future generation", settings.ctx, "999"},
	} {
		if _, err := a.resolveSettingsReadTarget(tc.ctx, tc.gen); err == nil {
			t.Errorf("%s accepted", tc.name)
		}
	}
	if _, err := a.resolveSettingsReadTarget(owner.ctx, gen); err == nil {
		t.Fatal("wrong caller window accepted")
	}

	settings.state.SetSettingsRoute(other.state.Name(), other.state.Workspace(), "models", "", other.state)
	if _, err := a.resolveSettingsReadTarget(settings.ctx, gen); err == nil {
		t.Fatal("stale generation after owner switch accepted")
	}
	gen2 := strconv.FormatUint(settings.state.Startup().SettingsGeneration, 10)
	if _, err := a.resolveSettingsReadTarget(settings.ctx, gen2); err != nil {
		t.Fatalf("rebound route should validate: %v", err)
	}
	other.state.SetWorkspace(filepath.Join(t.TempDir(), "changed"))
	if _, err := a.settingsProjectRulesRoot(settings.ctx, gen2); err == nil {
		t.Fatal("workspace mismatch should reject")
	}

	owner.state.SetWorkspace(ws)
	settings.state.SetSettingsRoute(owner.state.Name(), owner.state.Workspace(), "permissions", "", owner.state)
	gen = strconv.FormatUint(settings.state.Startup().SettingsGeneration, 10)
	if root, err := a.settingsProjectRulesRoot(settings.ctx, gen); err != nil || root != filepath.Clean(ws) {
		t.Fatalf("rules root = %q err=%v", root, err)
	}
	settings.state.SetSettingsRoute(owner.state.Name(), "", "permissions", "", owner.state)
	gen = strconv.FormatUint(settings.state.Startup().SettingsGeneration, 10)
	if _, err := a.settingsProjectRulesRoot(settings.ctx, gen); err == nil {
		t.Fatal("empty workspace accepted for project rules")
	}
	if !settings.state.HideSettings() {
		t.Fatal("expected settings hidden")
	}
	gen = strconv.FormatUint(settings.state.Startup().SettingsGeneration, 10)
	if _, err := a.resolveSettingsReadTarget(settings.ctx, gen); err == nil {
		t.Fatal("hidden settings accepted")
	}
}

type ownerActionCtx struct {
	ctx   context.Context
	state *windowState
}

type ownerActionFixture struct {
	app      *App
	owner    ownerActionCtx
	settings ownerActionCtx
	ws       string
}

func newOwnerActionFixture(t *testing.T) *ownerActionFixture {
	t.Helper()
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	ws := filepath.Join(t.TempDir(), "ws")
	mk := func(name string, mode windowreg.Mode, root string) ownerActionCtx {
		w := application.NewWindow(application.WebviewWindowOptions{Name: name})
		st := a.winReg.Add(windowSpec{Name: name, Mode: mode, Workspace: root})
		st.SetWindow(w)
		return ownerActionCtx{ctx: context.WithValue(context.Background(), application.WindowKey, w), state: st}
	}
	owner := mk("main", windowModeMain, ws)
	settings := mk("settings", windowreg.ModeSettings, ws)
	settings.state.SetSettingsRoute(owner.state.Name(), owner.state.Workspace(), "permissions", "", owner.state)
	return &ownerActionFixture{app: a, owner: owner, settings: settings, ws: ws}
}

func (f *ownerActionFixture) gen() string {
	return strconv.FormatUint(f.settings.state.Startup().SettingsGeneration, 10)
}

func TestSettingsOwnerActionTicketSingleFlight(t *testing.T) {
	f := newOwnerActionFixture(t)
	now := time.Now()
	if _, err := f.app.reserveSettingsOwnerAction(f.owner.ctx, "session-clear-grants", f.gen(), "r1", now); err == nil {
		t.Fatal("non-settings caller accepted")
	}
	if _, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "clear-all-sessions", f.gen(), "r1", now); err == nil {
		t.Fatal("non-whitelisted action accepted")
	}
	if _, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "bad id!", now); err == nil {
		t.Fatal("invalid request id accepted")
	}
	if _, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", "999", "r1", now); err == nil {
		t.Fatal("stale generation accepted")
	}

	rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "r1", now)
	if err != nil {
		t.Fatal(err)
	}
	dup, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "r1", now)
	if err != nil || dup != rec {
		t.Fatalf("duplicate request must reuse record: %v", err)
	}
	if _, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "turn-review-clear", f.gen(), "r2", now); err == nil {
		t.Fatal("second pending action on same settings instance must be busy")
	}
	if got := f.app.acceptSettingsOwnerActionReceipt(f.settings.ctx, rec.id, "ok", "forged", now); got != nil {
		t.Fatal("settings caller must not forge owner receipt")
	}
	if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "bogus", "x", now); got != nil {
		t.Fatal("unknown status accepted")
	}
	if got, _ := f.app.claimSettingsOwnerAction(f.settings.ctx, rec.id, "sess-1", "/ws", now); got.Status == "claimed" {
		t.Fatal("settings caller must not claim")
	}
	if claim, _ := f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess-1", "/ws", now); claim.Status != "claimed" {
		t.Fatalf("owner claim rejected: %+v", claim)
	}
	if again, _ := f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess-1", "/ws", now); again.Status != "busy" {
		t.Fatalf("duplicate claim must be busy: %+v", again)
	}
	if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "ok", "已清除", now); got != rec {
		t.Fatal("authentic owner receipt rejected")
	}
	if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "ok", "again", now); got != nil {
		t.Fatal("duplicate receipt must be rejected")
	}
	replay, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "r1", now.Add(time.Second))
	if err != nil || replay != rec || replay.result.Status != "ok" || replay.result.Message != "已清除" {
		t.Fatalf("replay must return cached result: %+v %v", replay, err)
	}
}

func TestSettingsOwnerActionReceiptGuards(t *testing.T) {
	t.Run("timeout then late receipt rejected", func(t *testing.T) {
		f := newOwnerActionFixture(t)
		now := time.Now()
		rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "turn-review-clear", f.gen(), "a", now)
		if err != nil {
			t.Fatal(err)
		}
		if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "ok", "late", now.Add(settingsOwnerActionWait+time.Second)); got != nil {
			t.Fatal("expired receipt accepted")
		}
		if rec.state != settingsOwnerActionDone || rec.result.Status != "timeout" {
			t.Fatalf("expired ticket must be terminal timeout: state=%s result=%+v", rec.state, rec.result)
		}
		if got, _ := f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess-1", "/ws", now); got.Status == "claimed" {
			t.Fatal("expired ticket must not be claimable")
		}
	})

	t.Run("generation change rejects late receipt", func(t *testing.T) {
		f := newOwnerActionFixture(t)
		now := time.Now()
		rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "turn-review-clear", f.gen(), "b", now)
		if err != nil {
			t.Fatal(err)
		}
		f.settings.state.SetSettingsRoute(f.owner.state.Name(), f.ws, "permissions", "", f.owner.state)
		if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "ok", "late", now); got != nil {
			t.Fatal("receipt after generation change accepted")
		}
	})

	t.Run("same-name owner replacement rejects receipt", func(t *testing.T) {
		f := newOwnerActionFixture(t)
		now := time.Now()
		rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "c", now)
		if err != nil {
			t.Fatal(err)
		}
		f.app.winReg.Remove("main")
		w := application.NewWindow(application.WebviewWindowOptions{Name: "main"})
		replacement := f.app.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain, Workspace: f.ws})
		replacement.SetWindow(w)
		if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "ok", "late", now); got != nil {
			t.Fatal("receipt from replaced owner accepted")
		}
	})

	t.Run("message sanitized and bounded", func(t *testing.T) {
		f := newOwnerActionFixture(t)
		now := time.Now()
		rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "d", now)
		if err != nil {
			t.Fatal(err)
		}
		long := strings.Repeat("长", settingsOwnerActionMaxMsg+20) + "\n\t"
		if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "failed", long, now); got == nil {
			t.Fatal("expected receipt accepted")
		}
		msg := rec.result.Message
		if strings.ContainsAny(msg, "\n\t") || len([]rune(msg)) > settingsOwnerActionMaxMsg+1 {
			t.Fatalf("message not sanitized/bounded: len=%d", len([]rune(msg)))
		}
	})
}

func TestSettingsOwnerActionClaimUsesHostTime(t *testing.T) {
	f := newOwnerActionFixture(t)
	rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "turn-review-clear", f.gen(), "expired-host", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	tx := &f.app.settingsOwnerActions
	tx.mu.Lock()
	rec.expires = time.Now().Add(-time.Second)
	tx.mu.Unlock()
	got, _ := f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess", "/ws", time.Time{})
	if got.Status != "timeout" || got.Claim != "" {
		t.Fatalf("expired host claim granted: %+v", got)
	}
}

func TestSettingsOwnerActionClaimExpiryBoundaries(t *testing.T) {
	f := newOwnerActionFixture(t)
	now := time.Now()
	rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "turn-review-clear", f.gen(), "long-exec", now)
	if err != nil {
		t.Fatal(err)
	}
	claimAt := now.Add(10 * time.Second)
	claim, _ := f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess-9", "/ws-a", claimAt)
	if claim.Status != "claimed" || rec.sessionID != "sess-9" || rec.sessionRoot != "/ws-a" {
		t.Fatalf("claim/bind failed: %+v rec=%+v", claim, rec)
	}
	after45 := now.Add(50 * time.Second)
	f.app.expireSettingsOwnerAction(rec.id, after45)
	if rec.state != settingsOwnerActionExecuting {
		t.Fatal("admitted action must not time out at 45s confirmation deadline")
	}
	if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "ok", "已完成", after45); got != rec {
		t.Fatalf("receipt after confirmation deadline rejected: %+v", got)
	}
	if rec.result.Status != "ok" || rec.result.Message != "已完成" {
		t.Fatalf("unexpected result: %+v", rec.result)
	}
	if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "failed", "late", after45.Add(time.Second)); got != nil {
		t.Fatal("duplicate result overwrote terminal state")
	}

	rec2, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "exec-unknown", now)
	if err != nil {
		t.Fatal(err)
	}
	if claim, _ := f.app.claimSettingsOwnerAction(f.owner.ctx, rec2.id, "sess-2", "/ws", now); claim.Status != "claimed" {
		t.Fatalf("second claim failed: %+v", claim)
	}
	expired := now.Add(settingsOwnerActionExecWait + time.Second)
	f.app.expireSettingsOwnerAction(rec2.id, expired)
	if rec2.state != settingsOwnerActionDone || rec2.result.Status != "unknown" || !strings.Contains(rec2.result.Message, "待核对") {
		t.Fatalf("execution timeout must become verifiable unknown: %+v", rec2.result)
	}
	if got := f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec2.id, "ok", "late", expired.Add(time.Second)); got != nil {
		t.Fatal("late receipt accepted after unknown")
	}
	next, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "next", expired.Add(2*time.Second))
	if err != nil || next == nil || next == rec2 {
		t.Fatalf("unknown record permanently blocked next action: %+v %v", next, err)
	}
	replay, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "exec-unknown", expired.Add(3*time.Second))
	if err != nil || replay != rec2 || replay.result.Status != "unknown" {
		t.Fatalf("replay after unknown must stay unknown: %+v %v", replay, err)
	}
}

func TestSettingsOwnerActionExitIntegration(t *testing.T) {
	t.Run("pending is cancelled without executing", func(t *testing.T) {
		f := newOwnerActionFixture(t)
		f.app.closeWaitBudget = 40 * time.Millisecond
		rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "exit-pending", time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if !f.app.prepareSettingsOwnerActionsForExit(f.settings.state, true) {
			t.Fatal("pending action must not block exit")
		}
		if rec.result.Status != "canceled" {
			t.Fatalf("pending action not canceled: %+v", rec.result)
		}
		if got, _ := f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess", "/ws", time.Now()); got.Status == "claimed" {
			t.Fatal("exit-cancelled action was claimed")
		}
	})

	t.Run("executing waits for existing result", func(t *testing.T) {
		f := newOwnerActionFixture(t)
		f.app.closeWaitBudget = 500 * time.Millisecond
		rec, _ := f.app.reserveSettingsOwnerAction(f.settings.ctx, "turn-review-clear", f.gen(), "exit-wait", time.Now())
		f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess", "/ws", time.Now())
		go func() {
			time.Sleep(30 * time.Millisecond)
			f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "ok", "已完成", time.Now())
		}()
		if !f.app.prepareSettingsOwnerActionsForExit(f.settings.state, true) || rec.result.Status != "ok" {
			t.Fatalf("exit did not wait for existing result: %+v", rec.result)
		}
	})

	t.Run("executing timeout blocks once then recovers", func(t *testing.T) {
		f := newOwnerActionFixture(t)
		f.app.closeWaitBudget = 25 * time.Millisecond
		rec, _ := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "exit-block", time.Now())
		f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess", "/ws", time.Now())
		if f.app.prepareSettingsOwnerActionsForExit(f.settings.state, true) {
			t.Fatal("unresolved executing action must block normal exit")
		}
		if rec.state != settingsOwnerActionExecuting {
			t.Fatal("blocked exit must not cancel executing action")
		}
		f.app.acceptSettingsOwnerActionReceipt(f.owner.ctx, rec.id, "ok", "done", time.Now())
		if !f.app.prepareSettingsOwnerActionsForExit(f.settings.state, true) {
			t.Fatal("next exit should pass after result arrives")
		}
	})

	t.Run("dead owner becomes unknown and next exit passes", func(t *testing.T) {
		f := newOwnerActionFixture(t)
		rec, _ := f.app.reserveSettingsOwnerAction(f.settings.ctx, "turn-review-clear", f.gen(), "exit-owner", time.Now())
		f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess", "/ws", time.Now())
		f.app.winReg.Remove("main")
		if f.app.prepareSettingsOwnerActionsForExit(f.settings.state, true) {
			t.Fatal("unknown result must block this exit round")
		}
		if rec.result.Status != "unknown" {
			t.Fatalf("dead owner must resolve unknown: %+v", rec.result)
		}
		if !f.app.prepareSettingsOwnerActionsForExit(f.settings.state, true) {
			t.Fatal("unknown record must not permanently block exit")
		}
	})
}

func TestSettingsOwnerActionRouteInvalidation(t *testing.T) {
	f := newOwnerActionFixture(t)
	var events []string
	f.app.closeEventSink = func(_ *application.WebviewWindow, name string, _ ...any) { events = append(events, name) }
	rec, err := f.app.reserveSettingsOwnerAction(f.settings.ctx, "session-clear-grants", f.gen(), "route-inv", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	f.app.invalidateSettingsOwnerActions(f.settings.state, nil, "设置窗口已变化")
	if rec.result.Status != "canceled" {
		t.Fatalf("route invalidation did not cancel pending: %+v", rec.result)
	}
	if len(events) != 1 || events[0] != "settings-owner-action-invalidated" {
		t.Fatalf("owner invalidation event missing: %v", events)
	}
	if got, _ := f.app.claimSettingsOwnerAction(f.owner.ctx, rec.id, "sess", "/ws", time.Now()); got.Status == "claimed" {
		t.Fatal("invalidated ticket claimed")
	}
}

func TestReadClassifierStatusSummary(t *testing.T) {
	appRoot := t.TempDir()
	got, err := readClassifierStatus(appRoot)
	if err != nil || got.Exists || got.FileCount != 0 {
		t.Fatalf("missing dir: %+v %v", got, err)
	}
	dir := filepath.Join(appRoot, "local-classifier")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "weights.json"), []byte("{\"delta\":{}}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "samples.jsonl"), []byte("line\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "other.txt"), []byte("ignore-me-long-content"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err = readClassifierStatus(appRoot)
	if err != nil || !got.Exists || got.FileCount != 2 || got.Bytes != 17 || !got.HasWeights || !got.HasSamples || got.UpdatedAt <= 0 {
		t.Fatalf("summary: %+v %v", got, err)
	}
	if _, err := readClassifierStatus(""); err == nil {
		t.Fatal("empty app root accepted")
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, dir); err == nil {
		if _, err := readClassifierStatus(appRoot); err == nil {
			t.Fatal("symlinked classifier dir accepted")
		}
	}
}

// TestCaptureDelaySeconds 延迟截图的秒数只在 1–60 之间有效：页面传上来的数不经过它不能进计时器。
func TestCaptureDelaySeconds(t *testing.T) {
	for _, ok := range []int{1, 3, 5, 10, 60} {
		if got, err := captureDelaySeconds(ok); err != nil || got != ok {
			t.Errorf("captureDelaySeconds(%d) = %d, %v；应原样放行", ok, got, err)
		}
	}
	for _, bad := range []int{-5, 0, 61, 3600, -1 << 30} {
		if got, err := captureDelaySeconds(bad); err == nil || got != 0 {
			t.Errorf("captureDelaySeconds(%d) = %d, %v；应报错", bad, got, err)
		}
	}
}

// TestBubbleAnchorX 倒计时气泡挂在鼠标所在屏、离光标远的那条竖边（挂在正中会盖住用户正要截的菜单）：
// 光标在该屏左半边就挂右边，否则挂左边；副屏原点为负时按它自己的坐标算，留白由调用方按缩放比给出。
func TestBubbleAnchorX(t *testing.T) {
	const inset = 74
	main := screencap.Monitor{X: 0, Y: 0, Width: 2560, Height: 1440}
	left := screencap.Monitor{X: -1920, Y: 100, Width: 1920, Height: 1080}
	tests := []struct {
		name    string
		m       screencap.Monitor
		cursorX int
		want    int
	}{
		{"主屏左半边 → 挂右边", main, 600, 2560 - inset},
		{"主屏右半边 → 挂左边", main, 2000, inset},
		{"主屏正中 → 算右半边，挂左边", main, 1280, inset},
		{"左边的副屏、光标在其左半边 → 挂该屏右边", left, -1500, -inset},
		{"左边的副屏、光标在其右半边 → 挂该屏左边", left, -300, -1920 + inset},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := bubbleAnchorX(tt.m, tt.cursorX, inset); got != tt.want {
				t.Fatalf("bubbleAnchorX = %d, want %d", got, tt.want)
			}
			// 落点始终在该屏内，且离光标至少半个屏。
			if got := bubbleAnchorX(tt.m, tt.cursorX, inset); got < tt.m.X || got >= tt.m.X+tt.m.Width {
				t.Fatalf("气泡横坐标 %d 落在屏 [%d, %d) 之外", got, tt.m.X, tt.m.X+tt.m.Width)
			}
		})
	}
}

// TestCaptureDelayGeneration 延迟截图的登记按代数对号：被收掉或被新的延迟取代之后，旧气泡晚到的回调
// 什么都不能动（不然会平白开一轮截图，或把新一代的登记清掉）；看门狗只收掉自己那一代还在等的东西。
func TestCaptureDelayGeneration(t *testing.T) {
	a := &App{}
	if a.forgetCaptureDelay(1) {
		t.Fatal("没有在等的延迟时，任何回调都不该对得上号")
	}
	if a.watchCaptureDelay(1); a.capture.delayGen.Load() != 0 {
		t.Fatal("对不上号的看门狗不该动任何东西")
	}

	// startCaptureDelay 的骨架：起一代，登记兜底计时与看门狗（这里不弹真气泡）。
	arm := func() int64 {
		a.closeCaptureDelay()
		gen := a.capture.delayGen.Add(1)
		a.capture.delayMu.Lock()
		a.capture.delayTimer = time.AfterFunc(time.Hour, func() {})
		a.capture.delayWatch = time.AfterFunc(time.Hour, func() {})
		a.capture.delayMu.Unlock()
		return gen
	}
	pending := func() bool {
		a.capture.delayMu.Lock()
		defer a.capture.delayMu.Unlock()
		return a.capture.delay != nil || a.capture.delayTimer != nil || a.capture.delayWatch != nil
	}

	first := arm()
	second := arm()
	if a.forgetCaptureDelay(first) {
		t.Fatal("旧一代的回调不该再被认：它已被新的延迟取代")
	}
	if !pending() {
		t.Fatal("旧回调不该把新一代的登记清掉")
	}
	if !a.forgetCaptureDelay(second) {
		t.Fatal("当前这一代走完了，应当被忘掉")
	}
	if pending() {
		t.Fatal("忘掉之后不该还有在等的东西")
	}

	// 看门狗：旧一代到点 → 不动；自己那一代到点 → 收掉，且不开截图。
	gen := arm()
	a.watchCaptureDelay(gen - 1)
	if !pending() {
		t.Fatal("旧一代的看门狗不该收掉新一代的登记")
	}
	a.watchCaptureDelay(gen)
	if pending() {
		t.Fatal("看门狗到点应把还在等的收掉")
	}

	// 被收掉（再触发一次截图 / 应用退出）之后：代数前进，晚到的回调对不上号。
	gen = arm()
	a.closeCaptureDelay()
	if pending() || a.forgetCaptureDelay(gen) {
		t.Fatal("closeCaptureDelay 之后不该再有在等的东西，旧回调也不该对得上号")
	}
}
