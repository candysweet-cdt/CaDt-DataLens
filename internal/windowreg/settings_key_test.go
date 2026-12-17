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
	state.SetSettingsRoute("main-2", "B", "editor-tabs", "opt-tab-close")
	for i := 0; i < 2; i++ {
		s := state.Startup()
		if s.Origin != "main-2" || s.Workspace != "B" || s.SettingsPane != "editor-tabs" || s.SettingsRow != "opt-tab-close" {
			t.Fatalf("stale route %+v", s)
		}
	}
}
