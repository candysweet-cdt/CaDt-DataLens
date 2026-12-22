package windowreg

import "testing"

func TestSettingsBootRouteDefaultsToStandalone(t *testing.T) {
	if settingsBootRoute != "standalone" || !UseStandaloneSettingsEntry() || SettingsBootURL() != "/settings-standalone.html" {
		t.Fatalf("默认必须使用独立设置窗：route=%q standalone=%v url=%q",
			settingsBootRoute, UseStandaloneSettingsEntry(), SettingsBootURL())
	}
}

func TestSettingsBootRouteValues(t *testing.T) {
	saved := settingsBootRoute
	t.Cleanup(func() { settingsBootRoute = saved })
	for _, tc := range []struct {
		route     string
		standalon bool
		url       string
	}{
		{"legacy", false, "/settings.html"},
		{"standalone", true, "/settings-standalone.html"},
		{"", false, "/settings.html"},
		{"unknown", false, "/settings.html"},
		{"Standalone", false, "/settings.html"},
		{"standalone ", false, "/settings.html"},
	} {
		settingsBootRoute = tc.route
		if got := UseStandaloneSettingsEntry(); got != tc.standalon {
			t.Errorf("route %q: standalone=%v, want %v", tc.route, got, tc.standalon)
		}
		if got := SettingsBootURL(); got != tc.url {
			t.Errorf("route %q: url=%q, want %q", tc.route, got, tc.url)
		}
	}
}

func TestMemoAndSettingsBootRoutesAreIndependent(t *testing.T) {
	savedMemo, savedSettings := memoBootRoute, settingsBootRoute
	t.Cleanup(func() {
		memoBootRoute = savedMemo
		settingsBootRoute = savedSettings
	})
	for _, memoRoute := range []string{"legacy", "standalone"} {
		for _, settingsRoute := range []string{"legacy", "standalone"} {
			memoBootRoute = memoRoute
			settingsBootRoute = settingsRoute
			wantMemo := memoRoute == "standalone"
			wantSettings := settingsRoute == "standalone"
			if got := UseStandaloneMemoEntry(); got != wantMemo {
				t.Errorf("memo=%q settings=%q: memo standalone=%v, want %v",
					memoRoute, settingsRoute, got, wantMemo)
			}
			if got := UseStandaloneSettingsEntry(); got != wantSettings {
				t.Errorf("memo=%q settings=%q: settings standalone=%v, want %v",
					memoRoute, settingsRoute, got, wantSettings)
			}
			wantURL := "/settings.html"
			if wantSettings {
				wantURL = "/settings-standalone.html"
			}
			if got := SettingsBootURL(); got != wantURL {
				t.Errorf("memo=%q settings=%q: url=%q, want %q",
					memoRoute, settingsRoute, got, wantURL)
			}
		}
	}
}
