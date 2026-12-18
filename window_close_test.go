package main

// window_close_test.go：托盘条件与单窗关闭时的应用级收尾。

import (
	"context"
	"testing"

	"datalens/internal/appconfig"
	"datalens/internal/terminal"
	"datalens/internal/watch"
	"datalens/internal/windowreg"

	"github.com/wailsapp/wails/v3/pkg/application"
)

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
