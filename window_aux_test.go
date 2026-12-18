package main

// window_aux_test.go：辅助窗口绑定里不需要建窗的路径（原 terminal_window_test.go，
// 随 terminal_window.go 合并进 window_aux.go 后归到这里）。

import (
	"context"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"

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
