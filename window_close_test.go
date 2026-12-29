package main

// window_close_test.go：托盘条件与单窗关闭时的应用级收尾。

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"datalens/internal/appconfig"
	"datalens/internal/convertcli"
	"datalens/internal/terminal"
	"datalens/internal/watch"
	"datalens/internal/windowreg"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestMainTrayLifetime(t *testing.T) {
	if !traySupported() {
		t.Skip("本平台没有系统托盘")
	}
	t.Setenv("APPDATA", t.TempDir())
	a := &App{ctx: context.Background(), winReg: windowreg.New[*application.WebviewWindow]()}
	a.convert = &convertcli.Options{}
	a.showTray()
	if a.tray != nil {
		t.Fatal("无头转换不应创建托盘")
	}
	a.convert = nil
	a.showTray()
	t.Cleanup(a.stopTray)
	icon := a.tray
	if icon == nil {
		t.Fatal("普通主窗口启动时应创建托盘")
	}
	for _, action := range []string{appconfig.CloseActionTray, appconfig.CloseActionAsk, appconfig.CloseActionExit} {
		if err := a.SetCloseAction(action); err != nil {
			t.Fatal(err)
		}
		a.quitRequested.Store(true)
		a.restoreFromTray()
		if a.quitRequested.Load() || a.tray != icon {
			t.Fatalf("关闭设置 %q 下恢复主窗口应复位退出标记并保留托盘", action)
		}
		a.showTray()
		if a.tray != icon {
			t.Fatal("多个主窗口应共用一个托盘图标")
		}
	}
	a.teardownDone.Store(true)
	a.stopTray()
	a.showTray()
	if a.tray != nil {
		t.Fatal("退出后不应重新创建托盘")
	}
}

func TestHiddenSettingsLifecycle(t *testing.T) {
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	st := a.winReg.Add(windowSpec{Name: "settings", Mode: windowreg.ModeSettings})
	w := application.NewWindow(application.WebviewWindowOptions{Name: "settings"})
	st.SetWindow(w)
	if a.hideSettingsOnClose(st) {
		t.Fatal("无主窗时不能隐藏")
	}
	main := a.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain})
	a.quitRequested.Store(true)
	if a.hideSettingsOnClose(st) {
		t.Fatal("退出时不能隐藏")
	}
	a.quitRequested.Store(false)
	if !st.HideSettings() || len(a.WindowList(nil)) != 1 || !a.windowCloseScope(main).exitsApp {
		t.Fatal("隐藏设置窗应退出切换列表且不阻止最后一个主窗退出")
	}
	st.SetSettingsRoute("main", "workspace", "general", "")
	if len(a.WindowList(nil)) != 2 || st.Window() != w {
		t.Fatal("重新打开应复用同一窗口")
	}
}

// TestWindowCloseScopeIgnoresIdleCaptureOverlays 守住「附属窗口关闭后不留隐藏进程」：
// 保活的截图遮罩平时隐藏、只是为了让下一次截图快一点才留着，不能让进程看起来还有窗口
// （否则单独运行的浮窗关掉后，会留下一个既无窗口又无托盘图标的隐藏进程）。
func TestWindowCloseScopeIgnoresIdleCaptureOverlays(t *testing.T) {
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	float := a.winReg.Add(windowSpec{Name: "float", Mode: windowModeFloat})
	a.winReg.Add(windowSpec{Name: "capture", Mode: windowreg.ModeCapture})
	a.winReg.Add(windowSpec{Name: "capture-2", Mode: windowreg.ModeCapture})
	if scope := a.windowCloseScope(float); !scope.exitsApp || scope.lastMain {
		t.Fatalf("只剩保活截图遮罩时关浮窗应退出应用：%+v", scope)
	}
	main := a.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain})
	if scope := a.windowCloseScope(float); scope.exitsApp || scope.lastMain {
		t.Fatalf("还有主窗口时关浮窗不应退出应用：%+v", scope)
	}
	if scope := a.windowCloseScope(main); !scope.exitsApp || !scope.lastMain {
		t.Fatalf("最后一个主窗口关闭应退出应用（带走遮罩）：%+v", scope)
	}
	// 关的就是遮罩自己（空闲到点 / 显示器拔掉）：只是收一扇保活窗，剩下的主窗口不是「最后一扇」。
	// 误判成应用退出的话，单主窗口下每截一次图、闲置五分钟，主窗口就被藏掉、服务全停而进程不退。
	if scope := a.windowCloseScope(a.winReg.Get("capture")); scope.exitsApp || scope.lastMain {
		t.Fatalf("销毁遮罩自己不应退出应用：%+v", scope)
	}
}

// 无主窗口形态（--ai-float / 终端独立窗）下关最后一扇业务窗：应用收尾时必须带走保活的截图遮罩——
// 它不计入「还剩几扇窗」，但只要还活着 Wails 就不会结束进程，留下的是服务已停的隐藏进程。
func TestWindowCloseTakesCaptureOverlaysOnExit(t *testing.T) {
	a := &App{
		winReg:   windowreg.New[*application.WebviewWindow](),
		Terminal: terminal.NewTerminal(terminal.Deps{}),
		Watcher:  watch.NewWatcher(watch.Deps{}),
	}
	float := a.winReg.Add(windowSpec{Name: "float", Mode: windowModeFloat})
	overlay := a.winReg.Add(windowSpec{Name: "capture", Mode: windowreg.ModeCapture})
	if a.beforeCloseWindow(float) {
		t.Fatal("没有未保存内容或后台任务时应允许关闭")
	}
	if !a.teardownDone.Load() || !overlay.ForceClosed() {
		t.Fatalf("应用应收尾并带走遮罩：teardown=%v overlayForceClosed=%v", a.teardownDone.Load(), overlay.ForceClosed())
	}
}

func TestShouldHideOnClose(t *testing.T) {
	cases := []struct {
		name         string
		action       string
		portable     bool
		force        bool
		quitRequest  bool
		shuttingDown bool
		want         bool
	}{
		{"默认直接退出", appconfig.CloseActionExit, true, false, false, false, false},
		{"空配置按退出处理", "", true, false, false, false, false},
		{"托盘模式主窗口一律藏", appconfig.CloseActionTray, true, false, false, false, true},
		{"托盘但本进程是附属窗口（浮窗/调试台）", appconfig.CloseActionTray, false, false, false, false, false},
		{"托盘但正在强制退出", appconfig.CloseActionTray, true, true, false, false, false},
		{"托盘但用户点了退出", appconfig.CloseActionTray, true, false, true, false, false},
		{"托盘但系统正在关机", appconfig.CloseActionTray, true, false, false, true, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := shouldHideOnClose(tc.action, tc.portable, tc.force, tc.quitRequest, tc.shuttingDown)
			if got != tc.want {
				t.Fatalf("shouldHideOnClose(%q, portable=%v, force=%v, quit=%v, shutdown=%v) = %v，期望 %v",
					tc.action, tc.portable, tc.force, tc.quitRequest, tc.shuttingDown, got, tc.want)
			}
		})
	}
}

func TestWindowCloseTeardown(t *testing.T) {
	cases := []struct {
		name        string
		anotherMain bool
		auxiliary   bool
		exitsApp    bool
	}{
		{"另一主窗口仍打开", true, true, false},
		{"最后主窗口带走辅助窗口", false, true, true},
		{"唯一主窗口退出", false, false, true},
	}
	for _, tc := range cases {
		for _, method := range []string{"普通关闭", "强制关闭"} {
			t.Run(tc.name+"/"+method, func(t *testing.T) {
				a := &App{
					winReg:   windowreg.New[*application.WebviewWindow](),
					Terminal: terminal.NewTerminal(terminal.Deps{}),
					Watcher:  watch.NewWatcher(watch.Deps{}),
				}
				st := a.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain})
				var peer, auxiliary *windowState
				if tc.anotherMain {
					peer = a.winReg.Add(windowSpec{Name: "main-2", Mode: windowModeMain})
				}
				if tc.auxiliary {
					auxiliary = a.winReg.Add(windowSpec{Name: "float", Mode: windowModeFloat})
				}
				if method == "强制关闭" {
					a.ForceClose(context.Background())
				} else if a.beforeCloseWindow(st) {
					t.Fatal("没有未保存内容或后台任务时应允许关闭")
				}
				if got := a.teardownDone.Load(); got != tc.exitsApp {
					t.Fatalf("应用级收尾 = %v，期望 %v", got, tc.exitsApp)
				}
				if auxiliary != nil && auxiliary.ForceClosed() != tc.exitsApp {
					t.Fatalf("强制关闭辅助窗口 = %v，期望 %v", auxiliary.ForceClosed(), tc.exitsApp)
				}
				if peer != nil && peer.ForceClosed() {
					t.Fatal("另一个主窗口应保留")
				}
			})
		}
	}
}

func TestWindowCloseWithUnsavedAuxiliary(t *testing.T) {
	a := &App{
		winReg:   windowreg.New[*application.WebviewWindow](),
		Terminal: terminal.NewTerminal(terminal.Deps{}),
		Watcher:  watch.NewWatcher(watch.Deps{}),
	}
	st := a.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain})
	auxiliary := a.winReg.Add(windowSpec{Name: "float", Mode: windowModeFloat})
	auxiliary.SetDirty(true)
	if !a.beforeCloseWindow(st) || a.teardownDone.Load() || auxiliary.ForceClosed() {
		t.Fatal("最后一个主窗口普通关闭时应先确认辅助窗口的未保存内容")
	}
	a.ForceClose(context.Background())
	if !a.teardownDone.Load() || !auxiliary.ForceClosed() || auxiliary.IsDirty() {
		t.Fatal("确认强制关闭后应收尾并关闭辅助窗口")
	}
}

func TestMemoCloseRosterProtectsAdmittedWriterBeforeAttach(t *testing.T) {
	a := &App{winReg: windowreg.New[*application.WebviewWindow]()}
	placeholder := a.winReg.Add(windowSpec{Name: "spec-only", Mode: windowModeMain})
	if memoCloseParticipant(placeholder) {
		t.Fatal("spec-only window cannot hold drafts")
	}
	gate := &a.gracefulQuit.MemoClose
	var pending *windowState
	if !gate.AdmitWriter(func() {
		pending = a.winReg.AddMemoWriter(windowSpec{Name: "memo-pending", Mode: windowModeMemo})
	}) {
		t.Fatal("could not admit test writer")
	}
	owners := a.memoCloseTargets(nil, true)
	if len(owners) != 1 || owners[0] != pending || pending.Window() != nil {
		t.Fatal("a real admitted writer is protected before native attach")
	}
	review, ok := gate.Begin([]string{pending.Name()}, pending.Name(), true)
	if !ok {
		t.Fatal("could not start close review")
	}
	defer gate.End(review, false)
	if a.MemoCloseVote(context.Background(), review.ID, "saved") {
		t.Fatal("an absent caller cannot vote for a pending writer")
	}
	called := false
	if gate.AdmitWriter(func() { called = true }) || called {
		t.Fatal("new writers cannot be registered during close review")
	}
}

type closeEvent struct {
	window *application.WebviewWindow
	name   string
	data   []any
}

type closeFixture struct {
	a         *App
	mu        sync.Mutex
	events    []closeEvent
	activated []*application.WebviewWindow
	finished  int
}

func newCloseFixture() *closeFixture {
	f := &closeFixture{a: &App{winReg: windowreg.New[*application.WebviewWindow]()}}
	f.a.closeWaitBudget = 40 * time.Millisecond
	f.a.closeEventSink = func(w *application.WebviewWindow, name string, data ...any) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.events = append(f.events, closeEvent{window: w, name: name, data: data})
	}
	f.a.appEventSink = func(name string, data ...any) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.events = append(f.events, closeEvent{name: name, data: data})
	}
	f.a.closeFocusSink = func(w *application.WebviewWindow) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.activated = append(f.activated, w)
	}
	return f
}

func eventRound(t *testing.T, ev closeEvent) string {
	t.Helper()
	if len(ev.data) == 0 {
		t.Fatal("event has no payload")
	}
	switch v := ev.data[0].(type) {
	case map[string]any:
		round, _ := v["round"].(string)
		return round
	case map[string]string:
		return v["round"]
	}
	t.Fatalf("unexpected event payload %T", ev.data[0])
	return ""
}

func (f *closeFixture) currentRound(t *testing.T) string {
	t.Helper()
	round := f.a.gracefulQuit.CurrentRound()
	if round == "" {
		t.Fatal("no active graceful quit round")
	}
	return round
}

func (f *closeFixture) ack(t *testing.T, w *application.WebviewWindow, round string) {
	t.Helper()
	f.a.AppGracefulQuitAck(windowContext(w), round)
}

func (f *closeFixture) add(name string, mode windowreg.Mode) (*windowState, *application.WebviewWindow) {
	w := application.NewWindow(application.WebviewWindowOptions{Name: name})
	st := f.a.winReg.Add(windowSpec{Name: name, Mode: mode})
	st.SetWindow(w)
	return st, w
}

func (f *closeFixture) find(name string, window *application.WebviewWindow) []closeEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []closeEvent
	for _, ev := range f.events {
		if ev.name == name && ev.window == window {
			out = append(out, ev)
		}
	}
	return out
}

func (f *closeFixture) count(name string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, ev := range f.events {
		if ev.name == name {
			n++
		}
	}
	return n
}

func (f *closeFixture) activatedCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.activated)
}

func windowContext(w *application.WebviewWindow) context.Context {
	return context.WithValue(context.Background(), application.WindowKey, w)
}

func waitFor(t *testing.T, message string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal(message)
		}
		time.Sleep(time.Millisecond)
	}
}

func runClose(a *App, st *windowState, all bool, done chan<- struct{}, onFinish func()) {
	go func() {
		defer func() { done <- struct{}{} }()
		a.runSettingsThenMemoClose(st, all, func() bool { onFinish(); return true })
	}()
}

func eventID(t *testing.T, ev closeEvent) string {
	t.Helper()
	if len(ev.data) == 0 {
		t.Fatal("event has no payload")
	}
	switch v := ev.data[0].(type) {
	case string:
		return v
	case map[string]any:
		id, _ := v["id"].(string)
		return id
	case map[string]string:
		return v["id"]
	}
	t.Fatalf("unexpected event payload %T", ev.data[0])
	return ""
}

func eventReason(t *testing.T, ev closeEvent) string {
	t.Helper()
	if len(ev.data) == 0 {
		t.Fatal("event has no payload")
	}
	if m, ok := ev.data[0].(map[string]string); ok {
		return m["reason"]
	}
	return ""
}

func eventGeneration(t *testing.T, ev closeEvent) string {
	t.Helper()
	if len(ev.data) == 0 {
		t.Fatal("event has no payload")
	}
	if m, ok := ev.data[0].(map[string]string); ok {
		return m["generation"]
	}
	return ""
}

func testSettingsWindow(f *closeFixture) (*windowState, *application.WebviewWindow) {
	st, w := f.add("settings", windowreg.ModeSettings)
	st.SetSettingsRoute("main", "D:/fixture", "general", "")
	return st, w
}

func TestSettingsThenMemoSuccessCoordinatesOnce(t *testing.T) {
	f := newCloseFixture()
	settings, sw := testSettingsWindow(f)
	gen := settings.Startup().SettingsGeneration
	_, mw := f.add("memo", windowreg.ModeMemo)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings review not emitted", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	if f.count("memo-close-review") != 0 {
		t.Fatal("memo froze before settings decided")
	}
	settingsID := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), settingsID, "saved") {
		t.Fatal("real settings vote rejected")
	}
	waitFor(t, "memo review not emitted after settings saved", func() bool {
		return len(f.find("memo-close-review", mw)) == 1
	})
	if !f.a.MemoCloseVote(windowContext(mw), eventID(t, f.find("memo-close-review", mw)[0]), "saved") {
		t.Fatal("real memo vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("successful close did not return")
	}
	if finished != 1 || f.count("settings-save-abort") != 0 || f.count("memo-close-abort") != 0 {
		t.Fatalf("not a single clean commit: finished=%d aborts=%d/%d", finished, f.count("settings-save-abort"), f.count("memo-close-abort"))
	}
	if f.activatedCount() != 0 {
		t.Fatal("successful close stole focus")
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("successful close leaked a gate")
	}
	if f.count("settings-save-review") != 1 || f.count("memo-close-review") != 1 {
		t.Fatal("duplicate review events emitted")
	}
	if gen == 0 {
		t.Fatal("fixture generation not initialized")
	}
}

func TestSettingsFailureVetoesBeforeMemoAndReveals(t *testing.T) {
	f := newCloseFixture()
	settings, sw := testSettingsWindow(f)
	if !settings.HideSettings() {
		t.Fatal("could not hide settings fixture")
	}
	gen := settings.Startup().SettingsGeneration
	_, mw := f.add("memo", windowreg.ModeMemo)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings review not emitted", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	id := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), id, "failed") {
		t.Fatal("failed vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("failed close did not return")
	}
	if finished != 0 || f.count("memo-close-review") != 0 || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("settings failure touched memo or committed")
	}
	aborts := f.find("settings-save-abort", sw)
	if len(aborts) != 1 || eventID(t, aborts[0]) != id || eventReason(t, aborts[0]) != "failed" {
		t.Fatalf("bad settings abort: %+v", aborts)
	}
	if eventGeneration(t, aborts[0]) != formatGen(gen) {
		t.Fatalf("abort generation %q != %q", eventGeneration(t, aborts[0]), formatGen(gen))
	}
	if settings.SettingsHidden() {
		t.Fatal("failed settings window stayed hidden")
	}
	if f.activatedCount() != 1 {
		t.Fatal("failed settings window was not brought back for retry")
	}
	if len(f.find("memo-close-abort", mw)) != 0 || f.a.settingsSaveReview.Active() {
		t.Fatal("settings failure leaked memo or gate state")
	}
}

func formatGen(v uint64) string {
	return strconv.FormatUint(v, 10)
}

func TestSettingsTimeoutDoesNotFreezeMemo(t *testing.T) {
	f := newCloseFixture()
	f.a.closeWaitBudget = 25 * time.Millisecond
	settings, sw := testSettingsWindow(f)
	if !settings.HideSettings() {
		t.Fatal("hide fixture")
	}
	gen := settings.Startup().SettingsGeneration
	f.add("memo", windowreg.ModeMemo)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timeout close did not return")
	}
	if finished != 0 || f.count("memo-close-review") != 0 {
		t.Fatal("settings timeout committed or froze memo")
	}
	aborts := f.find("settings-save-abort", sw)
	if len(aborts) != 1 || eventReason(t, aborts[0]) != "timeout" || eventGeneration(t, aborts[0]) != formatGen(gen) {
		t.Fatalf("bad timeout abort: %+v", aborts)
	}
	if settings.SettingsHidden() || f.activatedCount() != 1 {
		t.Fatal("timeout did not restore the settings window")
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("timeout leaked a gate")
	}
}

func TestMemoRefusalAfterSettingsSavedKeepsSettingsHiddenAndSilent(t *testing.T) {
	f := newCloseFixture()
	settings, sw := testSettingsWindow(f)
	if !settings.HideSettings() {
		t.Fatal("hide fixture")
	}
	gen := settings.Startup().SettingsGeneration
	_, mw := f.add("memo", windowreg.ModeMemo)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	settingsID := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), settingsID, "saved") {
		t.Fatal("settings saved vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	memoID := eventID(t, f.find("memo-close-review", mw)[0])
	if !f.a.MemoCloseVote(windowContext(mw), memoID, "failed") {
		t.Fatal("memo failed vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("memo refusal did not return")
	}
	if finished != 0 {
		t.Fatal("memo refusal committed close")
	}
	settingsAborts := f.find("settings-save-abort", sw)
	if len(settingsAborts) != 1 || eventID(t, settingsAborts[0]) != settingsID ||
		eventReason(t, settingsAborts[0]) != "canceled" || eventGeneration(t, settingsAborts[0]) != formatGen(gen) {
		t.Fatalf("bad settings cancel abort: %+v", settingsAborts)
	}
	if !settings.SettingsHidden() || f.activatedCount() != 0 {
		t.Fatal("memo refusal woke or focused the saved hidden settings window")
	}
	memoAborts := f.find("memo-close-abort", mw)
	if len(memoAborts) != 1 || eventID(t, memoAborts[0]) != memoID {
		t.Fatalf("bad memo abort: %+v", memoAborts)
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("memo refusal leaked a gate")
	}
}

func TestMemoTimeoutAfterSettingsSavedCancelsSettingsSilently(t *testing.T) {
	f := newCloseFixture()
	f.a.closeWaitBudget = 25 * time.Millisecond
	settings, sw := testSettingsWindow(f)
	if !settings.HideSettings() {
		t.Fatal("hide fixture")
	}
	_, mw := f.add("memo", windowreg.ModeMemo)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	id := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), id, "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("memo timeout did not return")
	}
	if finished != 0 {
		t.Fatal("memo timeout committed close")
	}
	sa := f.find("settings-save-abort", sw)
	if len(sa) != 1 || eventReason(t, sa[0]) != "canceled" {
		t.Fatalf("bad settings abort: %+v", sa)
	}
	ma := f.find("memo-close-abort", mw)
	if len(ma) != 1 || eventID(t, ma[0]) != eventID(t, f.find("memo-close-review", mw)[0]) {
		t.Fatalf("bad memo abort: %+v", ma)
	}
	if !settings.SettingsHidden() || f.activatedCount() != 0 {
		t.Fatal("memo timeout woke hidden saved settings")
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("memo timeout leaked a gate")
	}
}

func TestCommitValidationAfterMemoPassAbortsOriginalWindows(t *testing.T) {
	f := newCloseFixture()
	settings, sw := testSettingsWindow(f)
	if !settings.HideSettings() {
		t.Fatal("hide fixture")
	}
	gen := settings.Startup().SettingsGeneration
	_, mw := f.add("memo", windowreg.ModeMemo)
	f.a.closeTestHook = func(stage string) {
		if stage != "after-memo-pass" {
			return
		}
		f.a.winReg.Remove("memo")
		next := application.NewWindow(application.WebviewWindowOptions{Name: "memo"})
		ns := f.a.winReg.Add(windowSpec{Name: "memo", Mode: windowreg.ModeMemo})
		ns.SetWindow(next)
	}
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	settingsID := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), settingsID, "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	memoID := eventID(t, f.find("memo-close-review", mw)[0])
	if !f.a.MemoCloseVote(windowContext(mw), memoID, "saved") {
		t.Fatal("memo vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("swapped-window close did not return")
	}
	if finished != 0 {
		t.Fatal("swapped window authorized commit")
	}
	ma := f.find("memo-close-abort", mw)
	if len(ma) != 1 || eventID(t, ma[0]) != memoID {
		t.Fatalf("original frozen memo window did not receive matching abort: %+v", ma)
	}
	sa := f.find("settings-save-abort", sw)
	if len(sa) != 1 || eventReason(t, sa[0]) != "canceled" || eventGeneration(t, sa[0]) != formatGen(gen) {
		t.Fatalf("saved settings window missing matching cancel abort: %+v", sa)
	}
	if !settings.SettingsHidden() || f.activatedCount() != 0 {
		t.Fatal("canceled commit woke or focused settings")
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("canceled commit leaked a gate")
	}
}

func TestScopeChangeAfterMemoPassRejectsSingleSettingsClose(t *testing.T) {
	f := newCloseFixture()
	settings, sw := testSettingsWindow(f)
	f.a.closeTestHook = func(stage string) {
		if stage == "after-memo-pass" {
			_, _ = f.add("main", windowreg.ModeMain)
		}
	}
	done := make(chan struct{})
	finished := 0
	runClose(f.a, settings, false, done, func() { finished++ })
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	id := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), id, "saved") {
		t.Fatal("settings vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("scope-changed close did not return")
	}
	if finished != 0 {
		t.Fatal("single-window review authorized a wider exit")
	}
	sa := f.find("settings-save-abort", sw)
	if len(sa) != 1 || eventReason(t, sa[0]) != "canceled" {
		t.Fatalf("bad settings abort: %+v", sa)
	}
	if f.activatedCount() != 0 || f.a.settingsSaveReview.Active() {
		t.Fatal("scope cancel activated or leaked gate")
	}
}

func TestDuplicateExitStaleVotesAndRetry(t *testing.T) {
	f := newCloseFixture()
	_, sw := testSettingsWindow(f)
	_, mw := f.add("memo", windowreg.ModeMemo)
	_, wrongW := f.add("monitor", windowreg.ModeMonitor)
	done1 := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done1, func() { finished++ })
	waitFor(t, "first settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	id1 := eventID(t, f.find("settings-save-review", sw)[0])
	if f.a.SettingsSaveVote(windowContext(wrongW), id1, "saved") {
		t.Fatal("wrong window voted for settings")
	}
	if f.a.SettingsSaveVote(windowContext(sw), id1, "discard") {
		t.Fatal("settings accepted discard route")
	}
	doneDup := make(chan struct{})
	runClose(f.a, nil, true, doneDup, func() { finished++ })
	select {
	case <-doneDup:
	case <-time.After(time.Second):
		t.Fatal("duplicate exit did not return")
	}
	if f.count("settings-save-review") != 1 {
		t.Fatal("duplicate exit started a second review")
	}
	if !f.a.SettingsSaveVote(windowContext(sw), id1, "failed") {
		t.Fatal("first failed vote rejected")
	}
	if f.a.SettingsSaveVote(windowContext(sw), id1, "saved") {
		t.Fatal("duplicate vote accepted")
	}
	<-done1
	if finished != 0 || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("failed round committed or leaked gates")
	}

	// Cancel then edit/retry: same round gates released; old vote cannot authorize.
	done2 := make(chan struct{})
	runClose(f.a, nil, true, done2, func() { finished++ })
	waitFor(t, "second settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 2 })
	id2 := eventID(t, f.find("settings-save-review", sw)[1])
	if id2 == id1 {
		t.Fatal("review id did not advance")
	}
	if f.a.SettingsSaveVote(windowContext(sw), id1, "saved") {
		t.Fatal("old vote authorized retry")
	}
	if !f.a.SettingsSaveVote(windowContext(sw), id2, "saved") {
		t.Fatal("retry settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	memoID := eventID(t, f.find("memo-close-review", mw)[0])
	if !f.a.MemoCloseVote(windowContext(mw), memoID, "saved") {
		t.Fatal("retry memo vote rejected")
	}
	select {
	case <-done2:
	case <-time.After(2 * time.Second):
		t.Fatal("retry did not finish")
	}
	if finished != 1 {
		t.Fatal("retry did not commit exactly once")
	}
	if f.a.SettingsSaveVote(windowContext(sw), id2, "failed") || f.a.MemoCloseVote(windowContext(mw), memoID, "failed") {
		t.Fatal("late votes accepted after commit")
	}
}

func TestSpecOnlySettingsAndMemoWriterAdmission(t *testing.T) {
	f := newCloseFixture()
	// settings registry state without native window is not a real holder
	specOnly := f.a.winReg.Add(windowSpec{Name: "settings", Mode: windowreg.ModeSettings})
	if settingsCloseParticipant(specOnly) {
		t.Fatal("spec-only settings treated as participant")
	}
	var pending *windowState
	if !f.a.gracefulQuit.MemoClose.AdmitWriter(func() {
		pending = f.a.winReg.AddMemoWriter(windowSpec{Name: "memo-pending", Mode: windowreg.ModeMemo})
	}) {
		t.Fatal("admit writer failed")
	}
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "admitted writer not reviewed", func() bool { return len(f.find("memo-close-review", nil)) == 1 })
	// nil window event was routed to the test sink with nil window; vote requires real caller.
	if f.a.MemoCloseVote(context.Background(), eventID(t, f.find("memo-close-review", nil)[0]), "saved") {
		t.Fatal("sender-free vote accepted for admitted writer")
	}
	if !f.a.gracefulQuit.MemoClose.Vote(pending.Name(), eventID(t, f.find("memo-close-review", nil)[0]), true) {
		t.Fatal("pending writer vote not accepted")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("admitted writer close did not finish")
	}
	if finished != 1 || f.a.gracefulQuit.MemoClose.Active() || f.a.settingsSaveReview.Active() {
		t.Fatal("admitted writer close leaked state")
	}
}

func TestLightEditCommitGateWaitsSettingsThenMemoAndVetoKeepsDraftState(t *testing.T) {
	f := newCloseFixture()
	_, sw := testSettingsWindow(f)
	light, _ := f.add("light-edit-1", windowreg.ModeLightEdit)
	light.SetDirty(true)
	_, mw := f.add("memo", windowreg.ModeMemo)
	h := f.a.lightHost()

	first := make(chan bool, 1)
	go func() {
		_, ok := h.BeforeCommitClose(light, true)
		first <- ok
	}()
	waitFor(t, "light gate settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	if !f.a.SettingsSaveVote(windowContext(sw), eventID(t, f.find("settings-save-review", sw)[0]), "failed") {
		t.Fatal("settings failed vote rejected")
	}
	if <-first {
		t.Fatal("light edit committed after settings veto")
	}
	if light.ForceClosed() || !light.IsDirty() || f.count("memo-close-review") != 0 {
		t.Fatal("light edit veto changed draft state or touched memo")
	}

	second := make(chan bool, 1)
	go func() {
		_, ok := h.BeforeCommitClose(light, true)
		second <- ok
	}()
	waitFor(t, "retry settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 2 })
	if !f.a.SettingsSaveVote(windowContext(sw), eventID(t, f.find("settings-save-review", sw)[1]), "saved") {
		t.Fatal("settings saved vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	memoID := eventID(t, f.find("memo-close-review", mw)[0])
	if !f.a.MemoCloseVote(windowContext(mw), memoID, "failed") {
		t.Fatal("memo failed vote rejected")
	}
	if <-second {
		t.Fatal("light edit committed after sibling memo veto")
	}
	if light.ForceClosed() || !light.IsDirty() {
		t.Fatal("memo veto cleared or force-closed light editor")
	}
	sa := f.find("settings-save-abort", sw)
	if len(sa) != 2 || eventReason(t, sa[0]) != "failed" || eventReason(t, sa[1]) != "canceled" {
		t.Fatalf("bad settings aborts: %+v", sa)
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("light edit veto leaked gate")
	}
}

func setHolderLedger(t *testing.T, st *windowState, generation string, revision uint64) {
	t.Helper()
	if !st.SetSettingsLedger(generation, revision, true) {
		t.Fatalf("could not register settings ledger %q/%d", generation, revision)
	}
}

func memoVoteAll(t *testing.T, f *closeFixture, window *application.WebviewWindow, wantSaved bool) bool {
	t.Helper()
	f.mu.Lock()
	var ids []string
	for _, ev := range f.events {
		if ev.name == "memo-close-review" && ev.window == window {
			if len(ev.data) > 0 {
				if m, ok := ev.data[0].(map[string]any); ok {
					if id, ok := m["id"].(string); ok {
						ids = append(ids, id)
					}
				}
			}
		}
	}
	f.mu.Unlock()
	if len(ids) == 0 {
		return false
	}
	status := "saved"
	if !wantSaved {
		status = "failed"
	}
	return f.a.MemoCloseVote(windowContext(window), ids[len(ids)-1], status)
}

func approveRemainingMemo(t *testing.T, f *closeFixture, windows ...*application.WebviewWindow) {
	t.Helper()
	for _, w := range windows {
		waitFor(t, "memo review missing for "+w.Name(), func() bool { return len(f.find("memo-close-review", w)) > 0 })
		if !memoVoteAll(t, f, w, true) {
			t.Fatalf("memo save vote rejected for %s", w.Name())
		}
	}
}

// ForceQuitAll 的真实调用链：没有独立设置窗时也必须先审主窗/浮窗上的实际设置写入持有人，
// 不能让无关窗口投票，也不能在持有人投票前进入不可逆收尾。
func TestForceQuitAllReviewsMainAndFloatSettingsHoldersWithoutSettingsWindow(t *testing.T) {
	f := newCloseFixture()
	f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
	f.a.Watcher = watch.NewWatcher(watch.Deps{})
	mainSt, mw := f.add("main", windowModeMain)
	floatSt, fw := f.add("float", windowModeFloat)
	_, monitorW := f.add("monitor", windowModeMonitor)
	setHolderLedger(t, mainSt, "main-page-1", 1)
	setHolderLedger(t, floatSt, "float-page-1", 1)
	f.a.ForceQuitAll()
	waitFor(t, "main settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	waitFor(t, "float settings review missing", func() bool { return len(f.find("settings-save-review", fw)) == 1 })
	settingsID := eventID(t, f.find("settings-save-review", mw)[0])
	if got := eventID(t, f.find("settings-save-review", fw)[0]); got != settingsID {
		t.Fatalf("holders not in the same round: %q != %q", got, settingsID)
	}
	if len(f.find("settings-save-review", monitorW)) != 0 {
		t.Fatal("unrelated window without settings ledger entered review")
	}
	if f.a.SettingsSaveVote(windowContext(monitorW), settingsID, "saved") {
		t.Fatal("unrelated window self-reported success")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), settingsID, "saved") {
		t.Fatal("main holder saved vote rejected")
	}
	if len(f.find("memo-close-review", mw)) != 0 || len(f.find("memo-close-review", fw)) != 0 {
		t.Fatal("memo frozen before every settings holder settled")
	}
	if mainSt.ForceClosed() || floatSt.ForceClosed() {
		t.Fatal("closed while another settings holder was still pending")
	}
	if !f.a.SettingsSaveVote(windowContext(fw), settingsID, "saved") {
		t.Fatal("float holder saved vote rejected")
	}
	waitFor(t, "memo review missing after all settings holders saved", func() bool {
		return len(f.find("memo-close-review", mw)) == 1 && len(f.find("memo-close-review", fw)) == 1
	})
	approveRemainingMemo(t, f, mw, fw)
	waitFor(t, "force quit did not close holders", func() bool {
		return mainSt.ForceClosed() && floatSt.ForceClosed()
	})
	if !f.a.quitRequested.Load() || f.activatedCount() != 0 {
		t.Fatalf("unexpected force-quit state: quit=%v focused=%d", f.a.quitRequested.Load(), f.activatedCount())
	}
	if f.count("settings-save-abort") != 0 || f.count("memo-close-abort") != 0 {
		t.Fatal("successful force quit sent aborts")
	}
}

func TestForceQuitAllIncludesUnreportedMainWindow(t *testing.T) {
	f := newCloseFixture()
	_, mw := f.add("main", windowModeMain)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings review missing for unreported main", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	if !f.a.SettingsSaveVote(windowContext(mw), eventID(t, f.find("settings-save-review", mw)[0]), "saved") {
		t.Fatal("unreported main settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	if !memoVoteAll(t, f, mw, true) {
		t.Fatal("memo vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("no-write close did not return immediately")
	}
	if finished != 1 || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("no-write close did not commit cleanly")
	}
}

func TestMultiHolderSettingsFailureWakesOnlyFailedWindowAndRetry(t *testing.T) {
	f := newCloseFixture()
	settings, sw := testSettingsWindow(f)
	if !settings.HideSettings() {
		t.Fatal("hide fixture")
	}
	mainSt, mw := f.add("main", windowModeMain)
	mainSt.SetDirty(true)
	setHolderLedger(t, mainSt, "main-page-2", 1)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings reviews missing", func() bool {
		return len(f.find("settings-save-review", sw)) == 1 && len(f.find("settings-save-review", mw)) == 1
	})
	id1 := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), id1, "saved") {
		t.Fatal("settings saved vote rejected")
	}
	if f.a.SettingsSaveVote(windowContext(sw), id1, "failed") {
		t.Fatal("duplicate vote accepted")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), id1, "failed") {
		t.Fatal("main failed vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("failed multi-holder round did not return")
	}
	if finished != 0 || f.count("memo-close-review") != 0 {
		t.Fatal("failed settings round committed or touched memo")
	}
	sa := f.find("settings-save-abort", sw)
	ma := f.find("settings-save-abort", mw)
	if len(sa) != 1 || eventReason(t, sa[0]) != "canceled" || eventID(t, sa[0]) != id1 {
		t.Fatalf("saved settings holder should thaw silently: %+v", sa)
	}
	if len(ma) != 1 || eventReason(t, ma[0]) != "failed" || eventID(t, ma[0]) != id1 {
		t.Fatalf("failed main holder missing matching abort: %+v", ma)
	}
	if !settings.SettingsHidden() || f.activatedCount() != 1 {
		t.Fatalf("wake scope wrong: hidden=%v activated=%d", settings.SettingsHidden(), f.activatedCount())
	}
	if mainSt.ForceClosed() || !mainSt.IsDirty() || mainSt.Window() != mw {
		t.Fatal("failed holder lost draft state or window instance")
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("failed multi-holder round leaked gate")
	}

	// 改后重试：旧票不能授权下一轮，同一批持有人重新投票后才提交一次。
	done2 := make(chan struct{})
	runClose(f.a, nil, true, done2, func() { finished++ })
	waitFor(t, "retry reviews missing", func() bool {
		return len(f.find("settings-save-review", sw)) == 2 && len(f.find("settings-save-review", mw)) == 2
	})
	id2 := eventID(t, f.find("settings-save-review", sw)[1])
	if id2 == id1 || f.a.SettingsSaveVote(windowContext(mw), id1, "saved") {
		t.Fatal("old vote authorized retry")
	}
	if !f.a.SettingsSaveVote(windowContext(sw), id2, "saved") || !f.a.SettingsSaveVote(windowContext(mw), id2, "saved") {
		t.Fatal("retry holder vote rejected")
	}
	waitFor(t, "memo review missing on retry", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	if !memoVoteAll(t, f, mw, true) {
		t.Fatal("retry memo vote rejected")
	}
	select {
	case <-done2:
	case <-time.After(2 * time.Second):
		t.Fatal("retry did not finish")
	}
	if finished != 1 || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("retry did not commit exactly once")
	}
}

func TestSettingsLedgerRevisionChangeCancelsRoundAndRequiresRetry(t *testing.T) {
	f := newCloseFixture()
	mainSt, mw := f.add("main", windowModeMain)
	floatSt, fw := f.add("float", windowModeFloat)
	setHolderLedger(t, mainSt, "main-page-3", 1)
	setHolderLedger(t, floatSt, "float-page-3", 1)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "holder reviews missing", func() bool {
		return len(f.find("settings-save-review", mw)) == 1 && len(f.find("settings-save-review", fw)) == 1
	})
	id1 := eventID(t, f.find("settings-save-review", mw)[0])
	if !f.a.SettingsSaveVote(windowContext(mw), id1, "saved") {
		t.Fatal("main saved vote rejected")
	}
	if !mainSt.SetSettingsLedger("main-page-3", 2, true) {
		t.Fatal("could not bump main ledger revision")
	}
	if !f.a.SettingsSaveVote(windowContext(fw), id1, "saved") {
		t.Fatal("float saved vote rejected before commit check")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("revision-changed round did not return")
	}
	if finished != 0 || f.a.settingsSaveReview.Active() {
		t.Fatal("changed revision authorized commit or leaked gate")
	}
	for _, w := range []*application.WebviewWindow{mw, fw} {
		aborts := f.find("settings-save-abort", w)
		if len(aborts) != 1 || eventID(t, aborts[0]) != id1 || eventReason(t, aborts[0]) != "canceled" {
			t.Fatalf("changed participant %s missing cancel abort: %+v", w.Name(), aborts)
		}
	}
	if f.activatedCount() != 0 {
		t.Fatal("revision change woke a window")
	}

	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "retry reviews missing", func() bool {
		return len(f.find("settings-save-review", mw)) == 2 && len(f.find("settings-save-review", fw)) == 2
	})
	id2 := eventID(t, f.find("settings-save-review", mw)[1])
	if f.a.SettingsSaveVote(windowContext(mw), id1, "saved") {
		t.Fatal("old round vote accepted")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), id2, "saved") || !f.a.SettingsSaveVote(windowContext(fw), id2, "saved") {
		t.Fatal("retry holder votes rejected")
	}
	waitFor(t, "memo review missing", func() bool {
		return len(f.find("memo-close-review", mw)) == 1 && len(f.find("memo-close-review", fw)) == 1
	})
	approveRemainingMemo(t, f, mw, fw)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("retry did not finish")
	}
	if finished != 1 {
		t.Fatal("retry did not commit once")
	}
}

func TestSettingsGenerationChangeRejectsOldVoteAndRetrySucceeds(t *testing.T) {
	f := newCloseFixture()
	settings, sw := testSettingsWindow(f)
	if !settings.HideSettings() {
		t.Fatal("hide fixture")
	}
	gen := settings.Startup().SettingsGeneration
	mainSt, mw := f.add("main", windowModeMain)
	setHolderLedger(t, mainSt, "main-page-4", 1)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "reviews missing", func() bool {
		return len(f.find("settings-save-review", sw)) == 1 && len(f.find("settings-save-review", mw)) == 1
	})
	id1 := eventID(t, f.find("settings-save-review", sw)[0])
	settings.SetSettingsRoute("main", "D:/fixture", "general", "")
	if f.a.SettingsSaveVote(windowContext(sw), id1, "saved") {
		t.Fatal("vote after settings generation change accepted")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), id1, "saved") {
		t.Fatal("main vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("generation-changed round did not return")
	}
	if finished != 0 {
		t.Fatal("generation change authorized commit")
	}
	aborts := f.find("settings-save-abort", sw)
	newGen := settings.Startup().SettingsGeneration
	if newGen == gen || len(aborts) != 1 || eventReason(t, aborts[0]) != "timeout" || eventGeneration(t, aborts[0]) != formatGen(gen) {
		t.Fatalf("stale generation abort mismatch: gen=%d->%d %+v", gen, newGen, aborts)
	}
	if settings.SettingsHidden() || f.activatedCount() != 1 {
		t.Fatal("timed-out settings holder was not restored for retry")
	}
	if len(f.find("settings-save-abort", mw)) != 1 || eventReason(t, f.find("settings-save-abort", mw)[0]) != "canceled" {
		t.Fatalf("saved main should thaw silently: %+v", f.find("settings-save-abort", mw))
	}

	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "retry reviews missing", func() bool {
		return len(f.find("settings-save-review", sw)) == 2 && len(f.find("settings-save-review", mw)) == 2
	})
	id2 := eventID(t, f.find("settings-save-review", sw)[1])
	if f.a.SettingsSaveVote(windowContext(sw), id1, "saved") {
		t.Fatal("old generation vote authorized retry")
	}
	if !f.a.SettingsSaveVote(windowContext(sw), id2, "saved") || !f.a.SettingsSaveVote(windowContext(mw), id2, "saved") {
		t.Fatal("retry votes rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	if !memoVoteAll(t, f, mw, true) {
		t.Fatal("memo vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("retry did not finish")
	}
	if finished != 1 || f.a.settingsSaveReview.Active() {
		t.Fatal("retry did not commit once")
	}
}

func TestCommitAfterBothVotesRejectsSwappedHolderAndAbortsOriginalInstances(t *testing.T) {
	f := newCloseFixture()
	_, sw := testSettingsWindow(f)
	_, mw := f.add("main", windowModeMain)
	_, memoW := f.add("memo", windowModeMemo)
	mainSt := f.a.winReg.Get("main")
	setHolderLedger(t, mainSt, "main-page-5", 1)
	f.a.closeTestHook = func(stage string) {
		if stage != "after-memo-pass" {
			return
		}
		f.a.winReg.Remove("main")
		next := application.NewWindow(application.WebviewWindowOptions{Name: "main"})
		ns := f.a.winReg.Add(windowSpec{Name: "main", Mode: windowModeMain})
		ns.SetWindow(next)
	}
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings reviews missing", func() bool {
		return len(f.find("settings-save-review", sw)) == 1 && len(f.find("settings-save-review", mw)) == 1
	})
	settingsID := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), settingsID, "saved") || !f.a.SettingsSaveVote(windowContext(mw), settingsID, "saved") {
		t.Fatal("settings votes rejected")
	}
	waitFor(t, "memo reviews missing", func() bool {
		return len(f.find("memo-close-review", mw)) == 1 && len(f.find("memo-close-review", memoW)) == 1
	})
	memoID := eventID(t, f.find("memo-close-review", mw)[0])
	if !f.a.MemoCloseVote(windowContext(mw), memoID, "saved") || !f.a.MemoCloseVote(windowContext(memoW), memoID, "saved") {
		t.Fatal("memo votes rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("swapped-holder round did not return")
	}
	if finished != 0 {
		t.Fatal("swapped holder authorized commit")
	}
	sa := f.find("settings-save-abort", sw)
	if len(sa) != 1 || eventID(t, sa[0]) != settingsID || eventReason(t, sa[0]) != "canceled" {
		t.Fatalf("settings cancel abort mismatch: %+v", sa)
	}
	saMain := f.find("settings-save-abort", mw)
	if len(saMain) != 1 || eventID(t, saMain[0]) != settingsID || eventReason(t, saMain[0]) != "canceled" {
		t.Fatalf("original frozen main missing matching settings abort: %+v", saMain)
	}
	for _, w := range []*application.WebviewWindow{mw, memoW} {
		aborts := f.find("memo-close-abort", w)
		if len(aborts) != 1 || eventID(t, aborts[0]) != memoID {
			t.Fatalf("original frozen %s missing matching memo abort: %+v", w.Name(), aborts)
		}
	}
	if f.activatedCount() != 0 || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("swapped-holder cancel woke window or leaked gates")
	}
}

func TestBothVotesThenScopeChangeRejectsCommit(t *testing.T) {
	f := newCloseFixture()
	mainSt, mw := f.add("main", windowModeMain)
	setHolderLedger(t, mainSt, "main-page-6", 1)
	peer, _ := f.add("main-2", windowModeMain)
	scope := f.a.windowCloseScope(mainSt)
	if scope.exitsApp {
		t.Fatal("fixture needs a non-last main window scope")
	}
	f.a.closeTestHook = func(stage string) {
		if stage == "after-memo-pass" {
			f.a.winReg.Remove(peer.Name())
		}
	}
	done := make(chan struct{})
	finished := 0
	runClose(f.a, mainSt, false, done, func() { finished++ })
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	settingsID := eventID(t, f.find("settings-save-review", mw)[0])
	if !f.a.SettingsSaveVote(windowContext(mw), settingsID, "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	memoID := eventID(t, f.find("memo-close-review", mw)[0])
	if !f.a.MemoCloseVote(windowContext(mw), memoID, "saved") {
		t.Fatal("memo vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("scope-changed round did not return")
	}
	if finished != 0 {
		t.Fatal("scope change after both votes authorized commit")
	}
	sa := f.find("settings-save-abort", mw)
	if len(sa) != 1 || eventID(t, sa[0]) != settingsID || eventReason(t, sa[0]) != "canceled" {
		t.Fatalf("scope change missing settings abort: %+v", sa)
	}
	ma := f.find("memo-close-abort", mw)
	if len(ma) != 1 || eventID(t, ma[0]) != memoID {
		t.Fatalf("scope change missing memo abort: %+v", ma)
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("scope change leaked gate")
	}
}

func TestSettingsOnlyAndMemoOnlyWindowClose(t *testing.T) {
	t.Run("settings-only", func(t *testing.T) {
		f := newCloseFixture()
		settings, sw := testSettingsWindow(f)
		done := make(chan struct{})
		finished := 0
		runClose(f.a, settings, false, done, func() { finished++ })
		waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
		if f.count("memo-close-review") != 0 {
			t.Fatal("settings-only close touched memo")
		}
		if !f.a.SettingsSaveVote(windowContext(sw), eventID(t, f.find("settings-save-review", sw)[0]), "saved") {
			t.Fatal("settings vote rejected")
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("settings-only close did not finish")
		}
		if finished != 1 || f.count("settings-save-abort") != 0 || f.a.settingsSaveReview.Active() {
			t.Fatal("settings-only close did not commit cleanly")
		}
	})
	t.Run("memo-only", func(t *testing.T) {
		f := newCloseFixture()
		memoSt, mw := f.add("memo", windowModeMemo)
		memoSt.SetDirty(true)
		_, _ = f.add("main", windowModeMain)
		done := make(chan struct{})
		finished := 0
		runClose(f.a, memoSt, false, done, func() { finished++ })
		waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
		if f.count("settings-save-review") != 0 {
			t.Fatal("memo-only close entered settings review")
		}
		if !memoVoteAll(t, f, mw, true) {
			t.Fatal("memo vote rejected")
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("memo-only close did not finish")
		}
		if finished != 1 || !memoSt.IsDirty() || memoSt.ForceClosed() {
			t.Fatalf("memo-only close changed draft state: finished=%d dirty=%v force=%v", finished, memoSt.IsDirty(), memoSt.ForceClosed())
		}
	})
}

func TestLastMainWindowSettlesSettingsThenMemoOnSameWindow(t *testing.T) {
	f := newCloseFixture()
	mainSt, mw := f.add("main", windowModeMain)
	setHolderLedger(t, mainSt, "main-page-7", 1)
	mainSt.SetDirty(true)
	if !f.a.windowCloseScope(mainSt).exitsApp {
		t.Fatal("fixture main is not last")
	}
	done := make(chan struct{})
	finished := 0
	runClose(f.a, mainSt, true, done, func() { finished++ })
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	if f.count("memo-close-review") != 0 {
		t.Fatal("memo frozen before settings holder settled")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), eventID(t, f.find("settings-save-review", mw)[0]), "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	if !memoVoteAll(t, f, mw, true) {
		t.Fatal("memo vote rejected")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("last main close did not finish")
	}
	if finished != 1 || !mainSt.IsDirty() || f.count("settings-save-abort") != 0 || f.count("memo-close-abort") != 0 {
		t.Fatal("last main close did not commit cleanly")
	}
}

func TestUnresponsiveMemoThawsSavedHoldersSilently(t *testing.T) {
	f := newCloseFixture()
	f.a.closeWaitBudget = 25 * time.Millisecond
	settings, sw := testSettingsWindow(f)
	if !settings.HideSettings() {
		t.Fatal("hide fixture")
	}
	mainSt, mw := f.add("main", windowModeMain)
	mainSt.SetDirty(true)
	setHolderLedger(t, mainSt, "main-page-8", 1)
	_, memoW := f.add("memo", windowModeMemo)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings reviews missing", func() bool {
		return len(f.find("settings-save-review", sw)) == 1 && len(f.find("settings-save-review", mw)) == 1
	})
	settingsID := eventID(t, f.find("settings-save-review", sw)[0])
	if !f.a.SettingsSaveVote(windowContext(sw), settingsID, "saved") || !f.a.SettingsSaveVote(windowContext(mw), settingsID, "saved") {
		t.Fatal("settings votes rejected")
	}
	waitFor(t, "memo reviews missing", func() bool {
		return len(f.find("memo-close-review", mw)) == 1 && len(f.find("memo-close-review", memoW)) == 1
	})
	memoID := eventID(t, f.find("memo-close-review", memoW)[0])
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("unresponsive memo did not return")
	}
	if finished != 0 || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("unresponsive memo authorized commit or leaked gates")
	}
	for _, w := range []*application.WebviewWindow{mw, memoW} {
		aborts := f.find("memo-close-abort", w)
		if len(aborts) != 1 || eventID(t, aborts[0]) != memoID {
			t.Fatalf("unresponsive memo abort missing for %s: %+v", w.Name(), aborts)
		}
	}
	for _, w := range []*application.WebviewWindow{sw, mw} {
		aborts := f.find("settings-save-abort", w)
		if len(aborts) != 1 || eventID(t, aborts[0]) != settingsID || eventReason(t, aborts[0]) != "canceled" {
			t.Fatalf("saved holder %s not thawed silently: %+v", w.Name(), aborts)
		}
	}
	if !settings.SettingsHidden() || f.activatedCount() != 0 || !mainSt.IsDirty() {
		t.Fatal("timeout woke saved holders or cleared draft state")
	}
}

func TestSettingsCloseLedgerRejectsStaleGenerationAfterNewerReport(t *testing.T) {
	f := newCloseFixture()
	mainSt, mw := f.add("main", windowModeMain)
	if !f.a.SettingsCloseLedger(windowContext(mw), "page-2", 1, true) {
		t.Fatal("newer generation rejected")
	}
	if f.a.SettingsCloseLedger(windowContext(mw), "page-1", 9, true) {
		t.Fatal("stale generation report overwrote newer page ledger")
	}
	if l := mainSt.SettingsLedger(); l.Generation != "page-2" || l.Revision != 1 || !l.Present {
		t.Fatalf("stale generation damaged ledger: %+v", l)
	}
}

// 曾确认 Present=false 的窗口仍可能新登记写入域而上报失败/迟到；主窗/浮窗一律参与
// 预检，空闲由本窗 settle() 立即返回 true，不再按旧缺席账本跳过。
func TestForceQuitAllReviewsUnconfirmedAndConfirmedAbsentHolders(t *testing.T) {
	f := newCloseFixture()
	f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
	f.a.Watcher = watch.NewWatcher(watch.Deps{})
	mainSt, mw := f.add("main", windowModeMain)
	floatSt, fw := f.add("float", windowModeFloat)
	if f.a.SettingsCloseLedger(windowContext(mw), "", 0, true) {
		t.Fatal("invalid unreported ledger report accepted")
	}
	if !floatSt.SetSettingsLedger("float-absent", 0, false) {
		t.Fatal("could not record confirmed absent float ledger")
	}
	f.a.ForceQuitAll()
	waitFor(t, "unreported main window escaped settings review", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	waitFor(t, "confirmed absent float window skipped settings review", func() bool { return len(f.find("settings-save-review", fw)) == 1 })
	settingsID := eventID(t, f.find("settings-save-review", mw)[0])
	if mainSt.ForceClosed() || floatSt.ForceClosed() {
		t.Fatal("force quit closed holders before settings votes")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), settingsID, "saved") || !f.a.SettingsSaveVote(windowContext(fw), settingsID, "saved") {
		t.Fatal("holder vote rejected")
	}
	waitFor(t, "memo review missing for holders", func() bool {
		return len(f.find("memo-close-review", mw)) == 1 && len(f.find("memo-close-review", fw)) == 1
	})
	if !memoVoteAll(t, f, mw, true) || !memoVoteAll(t, f, fw, true) {
		t.Fatal("memo votes rejected")
	}
	waitFor(t, "holders did not close", func() bool { return mainSt.ForceClosed() && floatSt.ForceClosed() })
	if f.count("settings-save-abort") != 0 {
		t.Fatal("clean close sent settings aborts")
	}
}

func TestLedgerWriteOrReloadAfterSavedBeforeCommitCancelsAndThaws(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(t *testing.T, st *windowState)
	}{
		{"revision bump from programmatic write", func(t *testing.T, st *windowState) {
			if !st.SetSettingsLedger("main-page-mid", 2, true) {
				t.Error("fixture revision bump rejected")
			}
		}},
		{"page reload generation swap", func(t *testing.T, st *windowState) {
			if !st.SetSettingsLedger("main-page-mid-reloaded", 0, true) {
				t.Error("fixture reload generation rejected")
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newCloseFixture()
			mainSt, mw := f.add("main", windowModeMain)
			floatSt, fw := f.add("float", windowModeFloat)
			setHolderLedger(t, mainSt, "main-page-mid", 1)
			setHolderLedger(t, floatSt, "float-page-mid", 1)
			mutated := false
			f.a.closeTestHook = func(stage string) {
				if stage == "after-settings-pass" && !mutated {
					mutated = true
					tc.mutate(t, mainSt)
				}
			}
			done := make(chan struct{})
			finished := 0
			runClose(f.a, nil, true, done, func() { finished++ })
			waitFor(t, "settings reviews missing", func() bool {
				return len(f.find("settings-save-review", mw)) == 1 && len(f.find("settings-save-review", fw)) == 1
			})
			id1 := eventID(t, f.find("settings-save-review", mw)[0])
			if !f.a.SettingsSaveVote(windowContext(mw), id1, "saved") || !f.a.SettingsSaveVote(windowContext(fw), id1, "saved") {
				t.Fatal("settings votes rejected")
			}
			waitFor(t, "memo reviews missing", func() bool {
				return len(f.find("memo-close-review", mw)) == 1 && len(f.find("memo-close-review", fw)) == 1
			})
			memoID := eventID(t, f.find("memo-close-review", mw)[0])
			if !f.a.MemoCloseVote(windowContext(mw), memoID, "saved") || !f.a.MemoCloseVote(windowContext(fw), memoID, "saved") {
				t.Fatal("memo votes rejected")
			}
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("mid-round ledger change did not return")
			}
			if finished != 0 || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
				t.Fatal("mid-round ledger change authorized commit or leaked gates")
			}
			if f.activatedCount() != 0 {
				t.Fatal("mid-round cancel stole focus")
			}
			for _, w := range []*application.WebviewWindow{mw, fw} {
				sa := f.find("settings-save-abort", w)
				if len(sa) != 1 || eventID(t, sa[0]) != id1 || eventReason(t, sa[0]) != "canceled" {
					t.Fatalf("saved holder %s missing cancel abort: %+v", w.Name(), sa)
				}
				ma := f.find("memo-close-abort", w)
				if len(ma) != 1 || eventID(t, ma[0]) != memoID {
					t.Fatalf("memo holder %s missing matching abort: %+v", w.Name(), ma)
				}
			}
			// Retry needs a fresh ticket; old votes must not authorize it.
			runClose(f.a, nil, true, done, func() { finished++ })
			waitFor(t, "retry settings reviews missing", func() bool {
				return len(f.find("settings-save-review", mw)) == 2 && len(f.find("settings-save-review", fw)) == 2
			})
			id2 := eventID(t, f.find("settings-save-review", mw)[1])
			if id2 == id1 || f.a.SettingsSaveVote(windowContext(mw), id1, "saved") {
				t.Fatal("old settings vote authorized retry")
			}
			if !f.a.SettingsSaveVote(windowContext(mw), id2, "saved") || !f.a.SettingsSaveVote(windowContext(fw), id2, "saved") {
				t.Fatal("retry settings votes rejected")
			}
			waitFor(t, "retry memo reviews missing", func() bool {
				return len(f.find("memo-close-review", mw)) == 2 && len(f.find("memo-close-review", fw)) == 2
			})
			memoID2 := eventID(t, f.find("memo-close-review", mw)[1])
			if memoID2 == memoID || !f.a.MemoCloseVote(windowContext(mw), memoID2, "saved") || !f.a.MemoCloseVote(windowContext(fw), memoID2, "saved") {
				t.Fatal("retry memo votes rejected")
			}
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("retry did not finish")
			}
			if finished != 1 {
				t.Fatal("retry did not commit exactly once")
			}
		})
	}
}

func TestQuitAckTimeoutCancelsExitThawsSilentlyAndAllowsFreshRetry(t *testing.T) {
	f := newCloseFixture()
	f.a.ctx = context.Background()
	f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
	f.a.Watcher = watch.NewWatcher(watch.Deps{})
	f.a.closeWaitBudget = 25 * time.Millisecond
	mainSt, mw := f.add("main", windowModeMain)
	setHolderLedger(t, mainSt, "main-page-ack", 1)
	mainSt.SetDirty(true)
	waits := make(chan string, 4)
	f.a.closeTestHook = func(stage string) {
		if stage == "graceful-quit-wait" {
			waits <- stage
		}
	}
	f.a.beginSettingsReviewedQuit()
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	id1 := eventID(t, f.find("settings-save-review", mw)[0])
	if !f.a.SettingsSaveVote(windowContext(mw), id1, "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	memoID1 := eventID(t, f.find("memo-close-review", mw)[0])
	if !f.a.MemoCloseVote(windowContext(mw), memoID1, "saved") {
		t.Fatal("memo vote rejected")
	}
	select {
	case <-waits:
	case <-time.After(2 * time.Second):
		t.Fatal("final graceful quit wait missing")
	}
	round1 := f.currentRound(t)
	// No ACK arrives: the budget must cancel normal exit, not force quit.
	waitFor(t, "ack timeout did not release gates", func() bool {
		return !f.a.settingsSaveReview.Active() && !f.a.gracefulQuit.MemoClose.Active()
	})
	if mainSt.ForceClosed() || f.a.quitRequested.Load() || mainSt.Window() != mw {
		t.Fatal("ack timeout force-closed or lost the original window")
	}
	if !mainSt.IsDirty() || f.activatedCount() != 0 {
		t.Fatal("ack timeout cleared draft or stole focus")
	}
	canceled := f.find("app-graceful-quit-canceled", nil)
	if len(canceled) != 1 || eventRound(t, canceled[0]) != round1 {
		t.Fatalf("ack timeout did not broadcast matching cancel round: %+v", canceled)
	}
	// 迟到回执（旧轮次/旧实例）不得授权任何后续流程。
	f.a.AppGracefulQuitAck(windowContext(mw), round1)
	if mainSt.ForceClosed() {
		t.Fatal("late ack from timed-out round closed the window")
	}
	sa := f.find("settings-save-abort", mw)
	if len(sa) != 1 || eventID(t, sa[0]) != id1 || eventReason(t, sa[0]) != "canceled" {
		t.Fatalf("ack timeout did not thaw settings silently: %+v", sa)
	}
	ma := f.find("memo-close-abort", mw)
	if len(ma) != 1 || eventID(t, ma[0]) != memoID1 {
		t.Fatalf("ack timeout did not thaw memo: %+v", ma)
	}

	// Fresh --quit retry must use new tickets; the old tickets/votes remain invalid.
	f.a.beginSettingsReviewedQuit()
	waitFor(t, "retry settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 2 })
	id2 := eventID(t, f.find("settings-save-review", mw)[1])
	if id2 == id1 || f.a.SettingsSaveVote(windowContext(mw), id1, "saved") {
		t.Fatal("stale settings ticket authorized retry")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), id2, "saved") {
		t.Fatal("retry settings vote rejected")
	}
	waitFor(t, "retry memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 2 })
	memoID2 := eventID(t, f.find("memo-close-review", mw)[1])
	if memoID2 == memoID1 || !f.a.MemoCloseVote(windowContext(mw), memoID2, "saved") {
		t.Fatal("retry memo vote rejected")
	}
	select {
	case <-waits:
	case <-time.After(2 * time.Second):
		t.Fatal("retry final graceful wait missing")
	}
	round2 := f.currentRound(t)
	if round2 == round1 {
		t.Fatal("retry reused timed-out round id")
	}
	// 旧轮次迟到 ACK 仍被拒绝，新一轮必须用新轮次和真实窗口实例。
	f.a.AppGracefulQuitAck(windowContext(mw), round1)
	if mainSt.ForceClosed() {
		t.Fatal("stale round ack authorized retry")
	}
	f.ack(t, mw, round2)
	waitFor(t, "retry did not close after ack", func() bool { return mainSt.ForceClosed() })
	waitFor(t, "retry leaked gates", func() bool {
		return !f.a.settingsSaveReview.Active() && !f.a.gracefulQuit.MemoClose.Active()
	})
	if !f.a.quitRequested.Load() || f.activatedCount() != 0 {
		t.Fatalf("unexpected retry final state: quit=%v focus=%d", f.a.quitRequested.Load(), f.activatedCount())
	}
}

func TestSettingsCloseLedgerBindingScopesCallerIdentityModesAndRevision(t *testing.T) {
	f := newCloseFixture()
	settings, sw := testSettingsWindow(f)
	mainSt, mw := f.add("main", windowModeMain)
	_, fw := f.add("float", windowModeFloat)
	_, monitorW := f.add("monitor", windowModeMonitor)
	_, idleW := f.add("memo", windowModeMemo)
	if f.a.SettingsCloseLedger(context.Background(), "gen", 0, true) {
		t.Fatal("sender-free ledger report accepted")
	}
	for _, w := range []*application.WebviewWindow{monitorW, idleW} {
		if f.a.SettingsCloseLedger(windowContext(w), "gen", 0, true) {
			t.Fatalf("ineligible window %s ledger report accepted", w.Name())
		}
	}
	for _, w := range []*application.WebviewWindow{sw, mw, fw} {
		if !f.a.SettingsCloseLedger(windowContext(w), "gen-"+w.Name(), 0, true) {
			t.Fatalf("eligible window %s ledger report rejected", w.Name())
		}
	}
	if f.a.SettingsCloseLedger(windowContext(mw), "", 1, true) ||
		f.a.SettingsCloseLedger(windowContext(mw), "bad gen", 1, true) ||
		f.a.SettingsCloseLedger(windowContext(mw), "gen-main", -1, true) {
		t.Fatal("invalid ledger report accepted")
	}
	if !f.a.SettingsCloseLedger(windowContext(mw), "gen-main", 1, true) {
		t.Fatal("newer revision rejected")
	}
	if f.a.SettingsCloseLedger(windowContext(mw), "gen-main", 0, true) {
		t.Fatal("stale revision accepted")
	}
	other := application.NewWindow(application.WebviewWindowOptions{Name: "main"})
	if f.a.SettingsCloseLedger(windowContext(other), "gen-main", 2, true) {
		t.Fatal("same-name window instance without registry identity accepted")
	}
	if !f.a.SettingsCloseLedger(windowContext(mw), "gen-main-2", 0, true) ||
		mainSt.SettingsLedger().Generation != "gen-main-2" || settings.SettingsLedger().Generation != "gen-settings" {
		t.Fatal("page generation swap not reflected in state")
	}
}

func TestUpdaterGracefulQuitUsesJointSettingsReviewBeforeAck(t *testing.T) {
	f := newCloseFixture()
	f.a.ctx = context.Background()
	f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
	f.a.Watcher = watch.NewWatcher(watch.Deps{})
	waits := make(chan struct{}, 2)
	f.a.closeTestHook = func(stage string) {
		if stage == "graceful-quit-wait" {
			waits <- struct{}{}
		}
	}
	mainSt, mw := f.add("main", windowModeMain)
	setHolderLedger(t, mainSt, "main-page-9", 1)
	f.a.beginGracefulQuit()
	waitFor(t, "settings review missing in updater path", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	if len(f.find("memo-close-review", mw)) != 0 {
		t.Fatal("memo review emitted before settings holder saved")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), eventID(t, f.find("settings-save-review", mw)[0]), "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "memo review missing in updater path", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	if !memoVoteAll(t, f, mw, true) {
		t.Fatal("memo vote rejected")
	}
	select {
	case <-waits:
	case <-time.After(2 * time.Second):
		t.Fatal("graceful quit handoff did not wait for final ack")
	}
	if mainSt.ForceClosed() {
		t.Fatal("graceful quit force-closed before final ack")
	}
	f.ack(t, mw, f.currentRound(t))
	waitFor(t, "graceful quit did not finish after ack", func() bool { return mainSt.ForceClosed() })
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("updater path left settlement gate active")
	}
}

func TestInstallUpdateWaitsForJointPrecheckAndKeepsFrozenThroughHandoff(t *testing.T) {
	f := newCloseFixture()
	f.a.ctx = context.Background()
	f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
	f.a.Watcher = watch.NewWatcher(watch.Deps{})
	f.a.installQuitDelay = time.Millisecond
	waits := make(chan string, 4)
	f.a.closeTestHook = func(stage string) {
		if stage == "graceful-quit-wait" {
			waits <- stage
		}
	}
	mainSt, mw := f.add("main", windowModeMain)
	floatSt, fw := f.add("float", windowModeFloat)
	setHolderLedger(t, mainSt, "main-page-update", 1)
	setHolderLedger(t, floatSt, "float-page-update", 1)
	starts := 0
	errCh := make(chan error, 1)
	go func() {
		errCh <- f.a.installUpdateAfterReview(func() error { starts++; return nil })
	}()
	waitFor(t, "settings reviews missing", func() bool {
		return len(f.find("settings-save-review", mw)) == 1 && len(f.find("settings-save-review", fw)) == 1
	})
	if starts != 0 {
		t.Fatal("installer started before settings precheck passed")
	}
	if err := f.a.installUpdateAfterReview(func() error { starts++; return nil }); err == nil {
		t.Fatal("duplicate install click accepted during active precheck")
	}
	f.a.beginSettingsReviewedQuit()
	time.Sleep(10 * time.Millisecond)
	if len(f.find("settings-save-review", mw)) != 1 || len(f.find("settings-save-review", fw)) != 1 {
		t.Fatal("--quit reentry started a second settings precheck")
	}
	id1 := eventID(t, f.find("settings-save-review", mw)[0])
	if !f.a.SettingsSaveVote(windowContext(mw), id1, "saved") || !f.a.SettingsSaveVote(windowContext(fw), id1, "saved") {
		t.Fatal("settings votes rejected")
	}
	waitFor(t, "memo reviews missing", func() bool {
		return len(f.find("memo-close-review", mw)) == 1 && len(f.find("memo-close-review", fw)) == 1
	})
	if starts != 0 {
		t.Fatal("installer started before memo precheck passed")
	}
	if !memoVoteAll(t, f, mw, true) || !memoVoteAll(t, f, fw, true) {
		t.Fatal("memo votes rejected")
	}
	select {
	case <-waits:
	case <-time.After(2 * time.Second):
		t.Fatal("install handoff did not wait for final ack")
	}
	if starts != 0 {
		t.Fatal("installer launched before final ACK confirmation passed")
	}
	if !f.a.settingsSaveReview.Active() || !f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("settlement freeze released before handoff completed")
	}
	if mainSt.ForceClosed() || floatSt.ForceClosed() || f.count("settings-save-abort") != 0 || f.count("memo-close-abort") != 0 {
		t.Fatal("handoff mutated windows before final ack")
	}
	round := f.currentRound(t)
	if len(f.find("app-graceful-quit", nil)) != 1 {
		t.Fatal("install handoff opened more than one final confirmation round")
	}
	f.ack(t, mw, round)
	f.ack(t, fw, round)
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("install review returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("install handoff did not finish after final ack")
	}
	if starts != 1 {
		t.Fatalf("installer launch count = %d, want 1", starts)
	}
	waitFor(t, "install handoff did not close", func() bool { return mainSt.ForceClosed() && floatSt.ForceClosed() })
	waitFor(t, "install handoff leaked gates", func() bool {
		return !f.a.settingsSaveReview.Active() && !f.a.gracefulQuit.MemoClose.Active()
	})
	if err := f.a.installUpdateAfterReview(func() error { starts++; return nil }); err == nil || starts != 1 {
		t.Fatal("duplicate click after launch accepted a second start")
	}
	if len(f.find("app-graceful-quit", nil)) != 1 {
		t.Fatal("duplicate click started a second final confirmation round")
	}
	if f.activatedCount() != 0 {
		t.Fatal("successful install handoff stole focus")
	}
}

// 发起安装的窗口自身也是最终 ACK 的等待对象：安装调用阻塞等待回执时，同窗前端
// 仍能处理 app-graceful-quit 并回 ACK，不得自锁死。
func TestInstallUpdateInitiatingWindowAckDoesNotDeadlock(t *testing.T) {
	f := newCloseFixture()
	f.a.ctx = context.Background()
	f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
	f.a.Watcher = watch.NewWatcher(watch.Deps{})
	f.a.installQuitDelay = time.Millisecond
	mainSt, mw := f.add("main", windowModeMain)
	setHolderLedger(t, mainSt, "main-page-update-self", 1)
	f.a.appEventSink = func(name string, data ...any) {
		f.mu.Lock()
		f.events = append(f.events, closeEvent{name: name, data: data})
		f.mu.Unlock()
		if name != "app-graceful-quit" || len(data) == 0 {
			return
		}
		if payload, ok := data[0].(map[string]any); ok {
			if round, ok := payload["round"].(string); ok {
				// 模拟同窗前端事件处理器：在安装调用仍等待期间回执。
				go f.a.AppGracefulQuitAck(windowContext(mw), round)
			}
		}
	}
	starts := 0
	errCh := make(chan error, 1)
	go func() { errCh <- f.a.installUpdateAfterReview(func() error { starts++; return nil }) }()
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	if !f.a.SettingsSaveVote(windowContext(mw), eventID(t, f.find("settings-save-review", mw)[0]), "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	if !memoVoteAll(t, f, mw, true) {
		t.Fatal("memo vote rejected")
	}
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("self-ack update handoff failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("update handoff deadlocked waiting for initiating window's own ack")
	}
	if starts != 1 || !mainSt.ForceClosed() {
		t.Fatalf("self-ack handoff did not launch/close once: starts=%d closed=%v", starts, mainSt.ForceClosed())
	}
}

func TestInstallUpdateFinalAckTimeoutNeverLaunchesAndRetries(t *testing.T) {
	f := newCloseFixture()
	f.a.closeWaitBudget = 120 * time.Millisecond
	f.a.ctx = context.Background()
	f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
	f.a.Watcher = watch.NewWatcher(watch.Deps{})
	f.a.installQuitDelay = time.Millisecond
	mainSt, mw := f.add("main", windowModeMain)
	setHolderLedger(t, mainSt, "main-page-update-ack-timeout", 1)
	starts := 0
	errCh := make(chan error, 1)
	go func() { errCh <- f.a.installUpdateAfterReview(func() error { starts++; return nil }) }()
	waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
	if !f.a.SettingsSaveVote(windowContext(mw), eventID(t, f.find("settings-save-review", mw)[0]), "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	if !memoVoteAll(t, f, mw, true) {
		t.Fatal("memo vote rejected")
	}
	select {
	case err := <-errCh:
		if err == nil {
			t.Fatal("final ack timeout reported install success")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("final ack timeout did not return")
	}
	if starts != 0 || mainSt.ForceClosed() || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("final ack timeout launched, closed, or leaked state")
	}
	if f.count("settings-save-abort") != 1 || f.count("memo-close-abort") != 1 || f.activatedCount() != 0 {
		t.Fatal("final ack timeout did not thaw silently")
	}
	canceled := f.find("app-graceful-quit-canceled", nil)
	if len(canceled) != 1 {
		t.Fatalf("final ack timeout missing matching cancel broadcast: %+v", canceled)
	}
	// 重试：新轮次、新票据，最终 ACK 收齐后才启动一次。
	f.a.closeWaitBudget = 500 * time.Millisecond
	errCh = make(chan error, 1)
	go func() { errCh <- f.a.installUpdateAfterReview(func() error { starts++; return nil }) }()
	waitFor(t, "retry settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 2 })
	if !f.a.SettingsSaveVote(windowContext(mw), eventID(t, f.find("settings-save-review", mw)[1]), "saved") {
		t.Fatal("retry settings vote rejected")
	}
	waitFor(t, "retry memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 2 })
	if !memoVoteAll(t, f, mw, true) {
		t.Fatal("retry memo vote rejected")
	}
	waitFor(t, "retry final ack wait missing", func() bool { return f.a.gracefulQuit.CurrentRound() != "" })
	if starts != 0 {
		t.Fatal("retry launched before final ack")
	}
	f.ack(t, mw, f.currentRound(t))
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("retry after final ack timeout failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("retry did not return")
	}
	if starts != 1 || !mainSt.ForceClosed() {
		t.Fatalf("retry did not launch/close once: starts=%d closed=%v", starts, mainSt.ForceClosed())
	}
}
func TestInstallUpdateStartFailureThawsKeepsWindowAndRetries(t *testing.T) {
	f := newCloseFixture()
	f.a.ctx = context.Background()
	f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
	f.a.Watcher = watch.NewWatcher(watch.Deps{})
	f.a.installQuitDelay = time.Millisecond
	waits := make(chan string, 4)
	f.a.closeTestHook = func(stage string) {
		if stage == "graceful-quit-wait" {
			waits <- stage
		}
	}
	mainSt, mw := f.add("main", windowModeMain)
	setHolderLedger(t, mainSt, "main-page-install-fail", 1)
	mainSt.SetDirty(true)
	starts := 0
	succeed := false
	runInstall := func() chan error {
		result := make(chan error, 1)
		go func() {
			result <- f.a.installUpdateAfterReview(func() error {
				starts++
				if !succeed {
					return errors.New("synthetic installer start denied")
				}
				return nil
			})
		}()
		return result
	}
	approve := func(settingsWant, memoWant int) {
		waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", mw)) >= settingsWant })
		ids := f.find("settings-save-review", mw)
		if !f.a.SettingsSaveVote(windowContext(mw), eventID(t, ids[len(ids)-1]), "saved") {
			t.Fatal("settings vote rejected")
		}
		waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) >= memoWant })
		if !memoVoteAll(t, f, mw, true) {
			t.Fatal("memo vote rejected")
		}
	}
	result := runInstall()
	approve(1, 1)
	select {
	case <-waits:
	case <-time.After(2 * time.Second):
		t.Fatal("start failure handoff wait missing")
	}
	if starts != 0 {
		t.Fatal("installer started before final ack")
	}
	round1 := f.currentRound(t)
	f.ack(t, mw, round1)
	select {
	case err := <-result:
		if err == nil || !strings.Contains(err.Error(), "synthetic installer start denied") {
			t.Fatalf("start failure not surfaced: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("start failure did not return")
	}
	if starts != 1 || mainSt.ForceClosed() || !mainSt.IsDirty() || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("start failure did not thaw or preserve the original window and tickets")
	}
	if f.count("settings-save-abort") != 1 || f.count("memo-close-abort") != 1 || f.activatedCount() != 0 {
		t.Fatal("start failure abort/focus mismatch")
	}
	canceled := f.find("app-graceful-quit-canceled", nil)
	if len(canceled) != 1 || eventRound(t, canceled[0]) != round1 {
		t.Fatalf("start failure did not broadcast matching cancel round: %+v", canceled)
	}
	succeed = true
	result = runInstall()
	approve(2, 2)
	select {
	case <-waits:
	case <-time.After(2 * time.Second):
		t.Fatal("retry handoff wait missing")
	}
	if starts != 1 {
		t.Fatal("retry started before final ack")
	}
	round2 := f.currentRound(t)
	if round2 == round1 {
		t.Fatal("retry reused failed round id")
	}
	f.ack(t, mw, round2)
	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("retry after start failure failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("retry did not return")
	}
	waitFor(t, "retry install handoff did not close", func() bool { return mainSt.ForceClosed() })
	if starts != 2 {
		t.Fatalf("launch attempts = %d, want 2", starts)
	}
}

func TestInstallUpdatePrecheckVetoOrTimeoutNeverLaunches(t *testing.T) {
	t.Run("failed-settings", func(t *testing.T) {
		f := newCloseFixture()
		f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
		f.a.Watcher = watch.NewWatcher(watch.Deps{})
		mainSt, mw := f.add("main", windowModeMain)
		setHolderLedger(t, mainSt, "main-page-update-veto", 1)
		starts := 0
		errCh := make(chan error, 1)
		go func() { errCh <- f.a.installUpdateAfterReview(func() error { starts++; return nil }) }()
		waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", mw)) == 1 })
		if !f.a.SettingsSaveVote(windowContext(mw), eventID(t, f.find("settings-save-review", mw)[0]), "failed") {
			t.Fatal("failed vote rejected")
		}
		select {
		case err := <-errCh:
			if err == nil {
				t.Fatal("precheck failure reported install success")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("failed precheck did not return")
		}
		if starts != 0 || mainSt.ForceClosed() || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
			t.Fatal("failed precheck launched, closed, or leaked state")
		}
	})
	t.Run("timeout", func(t *testing.T) {
		f := newCloseFixture()
		f.a.closeWaitBudget = 25 * time.Millisecond
		f.a.Terminal = terminal.NewTerminal(terminal.Deps{})
		f.a.Watcher = watch.NewWatcher(watch.Deps{})
		mainSt, mw := f.add("main", windowModeMain)
		setHolderLedger(t, mainSt, "main-page-update-timeout", 1)
		starts := 0
		errCh := make(chan error, 1)
		go func() { errCh <- f.a.installUpdateAfterReview(func() error { starts++; return nil }) }()
		select {
		case err := <-errCh:
			if err == nil {
				t.Fatal("precheck timeout reported install success")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("precheck timeout did not return")
		}
		if starts != 0 || mainSt.ForceClosed() || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
			t.Fatal("timeout launched, closed, or leaked state")
		}
		aborts := f.find("settings-save-abort", mw)
		if len(aborts) != 1 || eventReason(t, aborts[0]) != "timeout" {
			t.Fatalf("timeout abort missing: %+v", aborts)
		}
	})
}

func TestLightEditApprovalSucceedsOnlyAfterSettingsAndMemoHoldersSave(t *testing.T) {
	f := newCloseFixture()
	_, sw := testSettingsWindow(f)
	light, _ := f.add("light-edit-success", windowreg.ModeLightEdit)
	light.SetDirty(true)
	_, mw := f.add("memo", windowreg.ModeMemo)
	h := f.a.lightHost()
	result := make(chan bool, 1)
	go func() {
		release, ok := h.BeforeCommitClose(light, true)
		if ok {
			release()
		}
		result <- ok
	}()
	waitFor(t, "light settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
	if !f.a.SettingsSaveVote(windowContext(sw), eventID(t, f.find("settings-save-review", sw)[0]), "saved") {
		t.Fatal("settings vote rejected")
	}
	waitFor(t, "light memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
	if !f.a.MemoCloseVote(windowContext(mw), eventID(t, f.find("memo-close-review", mw)[0]), "saved") {
		t.Fatal("memo vote rejected")
	}
	select {
	case ok := <-result:
		if !ok {
			t.Fatal("light edit approval failed after all holders saved")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("light edit approval did not return")
	}
	if light.ForceClosed() || !light.IsDirty() || f.count("settings-save-abort") != 0 || f.count("memo-close-abort") != 0 {
		t.Fatal("approval mutated draft or sent abort before caller commit")
	}
	if f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("approved light edit leaked gate")
	}
}

func TestForceCloseSingleSettingsAndMemoWindowUsesTargetedGate(t *testing.T) {
	t.Run("settings", func(t *testing.T) {
		f := newCloseFixture()
		settings, sw := testSettingsWindow(f)
		_, _ = f.add("main", windowModeMain)
		f.a.ForceClose(windowContext(sw))
		waitFor(t, "settings review missing", func() bool { return len(f.find("settings-save-review", sw)) == 1 })
		if f.count("memo-close-review") != 0 {
			t.Fatal("single settings close touched memo")
		}
		id := eventID(t, f.find("settings-save-review", sw)[0])
		if !f.a.SettingsSaveVote(windowContext(sw), id, "saved") {
			t.Fatal("settings vote rejected")
		}
		waitFor(t, "settings window not closed", func() bool { return settings.ForceClosed() })
		if f.count("settings-save-abort") != 0 || f.a.settingsSaveReview.Active() {
			t.Fatal("single settings close did not commit cleanly")
		}
	})
	t.Run("memo", func(t *testing.T) {
		f := newCloseFixture()
		memoSt, mw := f.add("memo", windowModeMemo)
		memoSt.SetDirty(true)
		_, _ = f.add("main", windowModeMain)
		f.a.ForceClose(windowContext(mw))
		waitFor(t, "memo review missing", func() bool { return len(f.find("memo-close-review", mw)) == 1 })
		if f.count("settings-save-review") != 0 {
			t.Fatal("single memo close entered settings review")
		}
		if !memoVoteAll(t, f, mw, true) {
			t.Fatal("memo vote rejected")
		}
		waitFor(t, "memo window not closed", func() bool { return memoSt.ForceClosed() })
		if memoSt.IsDirty() || f.a.gracefulQuit.MemoClose.Active() {
			t.Fatal("single memo close did not commit draft cleanly")
		}
	})
}

// 同一页面在结算期间因真实写入推进修订，投票必须接受并刷新票据指纹；投票之后再写
// 则仍会被提交前复核拒绝并静默解冻原窗，不抢焦点。
func TestSettingsVoteRefreshesSamePageRevisionAndPostVoteWriteCancels(t *testing.T) {
	f := newCloseFixture()
	mainSt, mw := f.add("main", windowModeMain)
	floatSt, fw := f.add("float", windowModeFloat)
	setHolderLedger(t, mainSt, "main-page-refresh", 1)
	setHolderLedger(t, floatSt, "float-page-refresh", 1)
	done := make(chan struct{})
	finished := 0
	runClose(f.a, nil, true, done, func() { finished++ })
	waitFor(t, "settings reviews missing", func() bool {
		return len(f.find("settings-save-review", mw)) == 1 && len(f.find("settings-save-review", fw)) == 1
	})
	id1 := eventID(t, f.find("settings-save-review", mw)[0])
	// main 在 settle 期间因真实写入推进修订（未换代）：投票刷新指纹后仍可保存。
	if !mainSt.SetSettingsLedger("main-page-refresh", 2, true) {
		t.Fatal("could not bump revision before vote")
	}
	if !f.a.SettingsSaveVote(windowContext(mw), id1, "saved") {
		t.Fatal("same-page revision bump before vote was rejected")
	}
	if !f.a.SettingsSaveVote(windowContext(fw), id1, "saved") {
		t.Fatal("float vote rejected")
	}
	waitFor(t, "memo reviews missing", func() bool {
		return len(f.find("memo-close-review", mw)) == 1 && len(f.find("memo-close-review", fw)) == 1
	})
	// 投 saved 后同一写者再发程序性写：修订继续推进，提交前复核必须拒绝。
	if !mainSt.SetSettingsLedger("main-page-refresh", 3, true) {
		t.Fatal("could not bump revision after vote")
	}
	approveRemainingMemo(t, f, mw, fw)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("post-vote write round did not return")
	}
	if finished != 0 || f.a.settingsSaveReview.Active() || f.a.gracefulQuit.MemoClose.Active() {
		t.Fatal("post-vote programmatic write authorized commit or leaked gates")
	}
	if f.activatedCount() != 0 {
		t.Fatal("post-vote cancel stole focus")
	}
	for _, w := range []*application.WebviewWindow{mw, fw} {
		aborts := f.find("settings-save-abort", w)
		if len(aborts) != 1 || eventID(t, aborts[0]) != id1 || eventReason(t, aborts[0]) != "canceled" {
			t.Fatalf("holder %s missing silent cancel abort: %+v", w.Name(), aborts)
		}
		if len(f.find("memo-close-abort", w)) != 1 {
			t.Fatalf("holder %s missing memo abort: %+v", w.Name(), f.find("memo-close-abort", w))
		}
	}
}
