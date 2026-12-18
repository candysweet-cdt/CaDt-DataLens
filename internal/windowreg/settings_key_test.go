package windowreg

import "testing"

func TestSettingsWindowStableRoute(t *testing.T) {
	for _, s := range []string{"general", "fmt-md", "opt-writing-mode", "prefs.alpha:1"} {
		if !SettingsKey(s) {
			t.Errorf("valid key rejected: %q", s)
		}
	}
	for _, s := range []string{"", "../private", "x[]", "x y", "a/b"} {
		if SettingsKey(s) {
			t.Errorf("unexpected key %q", s)
		}
	}
	state := State[int]{spec: Spec{Name: "settings", Mode: ModeSettings}}
	state.SetSettingsRoute("main", "A", "general", "")
	if !state.HideSettings() || !state.SettingsHidden() || state.MarkShownOnce() {
		t.Fatal("隐藏后不能被延迟到达的首次导航唤醒")
	}
	state.SetSettingsRoute("main-2", "B", "editor-tabs", "opt-tab-close")
	if state.SettingsHidden() {
		t.Fatal("新路由应唤醒设置窗")
	}
	for i := 0; i < 2; i++ {
		s := state.Startup()
		if s.Origin != "main-2" || s.Workspace != "B" || s.SettingsPane != "editor-tabs" || s.SettingsRow != "opt-tab-close" {
			t.Fatalf("stale route %+v", s)
		}
	}
}

func TestHideSettingsEligibility(t *testing.T) {
	for _, tc := range []struct {
		mode                        Mode
		dirty, running, force, want bool
	}{
		{ModeSettings, false, false, false, true},
		{ModeSettings, true, false, false, false},
		{ModeSettings, false, true, false, false},
		{ModeSettings, false, false, true, false},
		{ModeMain, false, false, false, false},
	} {
		st := State[int]{spec: Spec{Mode: tc.mode}, dirty: tc.dirty, aiRunning: tc.running, forceClose: tc.force}
		if st.HideSettings() != tc.want || st.SettingsHidden() != tc.want {
			t.Errorf("unexpected hide decision: %+v", tc)
		}
	}
}
