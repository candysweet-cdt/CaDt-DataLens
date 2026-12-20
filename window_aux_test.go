package main

// window_aux_test.go：辅助窗口绑定里不需要建窗的路径（原 terminal_window_test.go，
// 随 terminal_window.go 合并进 window_aux.go 后归到这里）。

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/appconfig"
	"datalens/internal/screencap"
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

// captureSettings：读 config.json 的 capture 段并归一；与本应用其它全局热键撞车时回落默认键。
func TestCaptureSettingsReadConfigAndFallBackOnClash(t *testing.T) {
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
	if err := appconfig.Update(func(c *appconfig.Config) { c.Capture.Hotkey = hotkeyAIFloat }); err != nil {
		t.Fatal(err)
	}
	if got := captureSettings(); got.Hotkey != screencap.DefaultHotkey {
		t.Fatalf("与 AI 浮窗热键撞车应回落默认键：%+v", got)
	}
	disabled := false
	if err := appconfig.Update(func(c *appconfig.Config) { c.Capture.Enabled = &disabled }); err != nil {
		t.Fatal(err)
	}
	if captureSettings().Enabled {
		t.Fatal("关掉开关后不应再启用截图热键")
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
		LoadSettings:        func() screencap.Settings { return screencap.DefaultSettings() },
		ClipboardWriteImage: func([]byte) error { return nil },
		SaveDialog:          func(context.Context, string) (string, error) { return "", nil },
		SessionEnded:        func() {}, OverlaysReady: func() {},
	})
	a := &App{winReg: windowreg.New[*application.WebviewWindow](), screencapService: svc, screenCap: engine}
	a.startScreenCapture()
	<-platform.entered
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

// 保活的截图遮罩不是用户可切换的窗口：快速切换列表里不该出现「窗口 capture」，
// 也不能按名字把它聚焦出来（它平时是隐藏的）。
func TestWindowListAndFocusSkipCaptureOverlays(t *testing.T) {
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	a.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain})
	a.winReg.Add(windowSpec{Name: "float", Mode: windowModeFloat})
	a.winReg.Add(windowSpec{Name: "capture", Mode: windowreg.ModeCapture})
	a.winReg.Add(windowSpec{Name: "capture-2", Mode: windowreg.ModeCapture})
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
