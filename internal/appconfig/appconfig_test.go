package appconfig

import (
	"os"
	"path/filepath"
	"testing"
)

func TestConfigPathUnderAppData(t *testing.T) {
	base := t.TempDir()
	t.Setenv("AppData", base)
	root := filepath.Join(base, "CandySweet", "CaDt-DataLens")
	if got, want := Path(), filepath.Join(root, "config.json"); got != want {
		t.Fatalf("config.json 路径不符: %q != %q", got, want)
	}
	if got := Read(); got.OpenMode != "tab" || got.PluginsPathMode != "appdata" {
		t.Fatalf("默认配置不符: %+v", got)
	}
}

func TestPluginsPathModeDefaultGlobalAndLegacyPortable(t *testing.T) {
	base := t.TempDir()
	t.Setenv("AppData", base)
	root := filepath.Join(base, "CandySweet", "CaDt-DataLens")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}

	// 无 config.json：默认走全局应用数据目录（appdata）
	if got := Read().PluginsPathMode; got != "appdata" {
		t.Fatalf("默认插件目录模式 = %q，期望 appdata", got)
	}

	// 老用户显式保存的 portable 必须被尊重，不能被新默认值覆盖
	cfgPath := filepath.Join(root, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"openMode":"tab","pluginsPathMode":"portable"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := Read().PluginsPathMode; got != "portable" {
		t.Fatalf("旧配置 portable 被覆盖成 %q，期望保留 portable", got)
	}

	// 非法取值回落默认 appdata
	if err := os.WriteFile(cfgPath, []byte(`{"openMode":"tab","pluginsPathMode":"weird"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := Read().PluginsPathMode; got != "appdata" {
		t.Fatalf("非法取值应回落 appdata，得到 %q", got)
	}
}

func TestSaveReadRoundTrip(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	cfg := Read()
	cfg.OpenMode = "window" // 旧配置残留的 window：读回应回落 tab（多窗口已禁用）
	cfg.DeveloperMode = true
	cfg.DisabledPlugins = []string{"demo"}
	if err := Save(cfg); err != nil {
		t.Fatal(err)
	}
	got := Read()
	if got.OpenMode != "tab" || !got.DeveloperMode || len(got.DisabledPlugins) != 1 || got.DisabledPlugins[0] != "demo" {
		t.Fatalf("读回配置不符（window 应回落 tab）: %+v", got)
	}
	if _, err := os.Stat(Path()); err != nil {
		t.Fatalf("config.json 未写入: %v", err)
	}
}

func TestAutoStartIsExplicitAndPersistsAcrossSettings(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	if AutoStart() {
		t.Fatal("enabled on fresh install")
	}
	if err := SaveAutoStart(true); err != nil {
		t.Fatal(err)
	}
	if e := SaveCloseAction("tray"); e != nil {
		t.Fatal(e)
	}
	if !AutoStart() {
		t.Fatal("unrelated settings erased opt-in")
	}
	if e := SaveAutoStart(false); e != nil {
		t.Fatal(e)
	}
	if AutoStart() || CloseAction() != "tray" {
		t.Fatal("settings fields interfered")
	}
}

func TestCloseActionDefaultAndRoundTrip(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	// 缺省是「每次询问」：点 X 弹三选一，让用户自己决定退出还是留后台
	if got := CloseAction(); got != CloseActionAsk {
		t.Fatalf("默认关闭行为不符: %q", got)
	}
	if err := SaveCloseAction(CloseActionTray); err != nil {
		t.Fatal(err)
	}
	if got := CloseAction(); got != CloseActionTray {
		t.Fatalf("读回关闭行为不符: %q", got)
	}
	// 只改关闭行为不能把别的字段冲掉
	cfg := Read()
	cfg.OpenMode = "tab"
	cfg.DeveloperMode = true
	if err := Save(cfg); err != nil {
		t.Fatal(err)
	}
	if err := SaveCloseAction(CloseActionExit); err != nil {
		t.Fatal(err)
	}
	back := Read()
	if back.CloseAction != CloseActionExit || back.OpenMode != "tab" || !back.DeveloperMode {
		t.Fatalf("SaveCloseAction 丢了其它字段: %+v", back)
	}
}

func TestNormalizeCloseAction(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"ask", CloseActionAsk},
		{"tray", CloseActionTray},
		{"exit", CloseActionExit},
		{"", CloseActionExit},
		{"TRAY", CloseActionExit}, // 大小写不认：不猜用户意图，回落最安全的退出
		{"minimize", CloseActionExit},
	} {
		if got := NormalizeCloseAction(tc.in); got != tc.want {
			t.Errorf("NormalizeCloseAction(%q) = %q，期望 %q", tc.in, got, tc.want)
		}
	}
}

func TestCloseActionIgnoresBrokenStorage(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	if err := os.MkdirAll(filepath.Dir(Path()), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(Path(), []byte(`{"closeAction":"tray","openMode":`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := CloseAction(); got != CloseActionAsk {
		t.Fatalf("坏配置必须回落默认值（ask），得到 %q", got)
	}
}

func TestUpdatePreservesUnreadableConfig(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	if err := os.MkdirAll(filepath.Dir(Path()), 0755); err != nil {
		t.Fatal(err)
	}
	bad := "{"
	if err := os.WriteFile(Path(), []byte(bad), 0600); err != nil {
		t.Fatal(err)
	}
	if err := SaveCloseAction("tray"); err == nil {
		t.Fatal("bad config silently overwritten")
	}
	if b, err := os.ReadFile(Path()); err != nil || string(b) != bad {
		t.Fatalf("bad config lost: %q %v", b, err)
	}
}
