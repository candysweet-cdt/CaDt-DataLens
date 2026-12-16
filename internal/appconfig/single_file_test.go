package appconfig

import (
	"bytes"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func isolateConfig(t *testing.T) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("AppData", root)
	t.Setenv("XDG_CONFIG_HOME", root)
	t.Setenv("HOME", root)
	if !filepath.IsLocal(mustRelative(t, root, Path())) {
		t.Fatal("configuration must be isolated in temp")
	}
}

func mustRelative(t *testing.T, root, name string) string {
	t.Helper()
	rel, err := filepath.Rel(root, name)
	if err != nil {
		t.Fatal(err)
	}
	return rel
}

func TestSingleFileLaunchModeDefaultsAndPersistence(t *testing.T) {
	isolateConfig(t)
	if got := SingleFileLaunchMode(); got != SingleFileLaunchFull {
		t.Fatal(got)
	}
	if _, e := os.Stat(Path()); !os.IsNotExist(e) {
		t.Fatalf("reading must not create config: %v", e)
	}
	if e := os.MkdirAll(filepath.Dir(Path()), 0700); e != nil {
		t.Fatal(e)
	}
	for _, s := range []string{
		`{"openMode":"window","developerMode":true,"pluginsPathMode":"portable"}`,
		`{"openMode":"window","developerMode":true,"pluginsPathMode":"portable","singleFileLaunchMode":"auto"}`,
		`{"openMode":"window","developerMode":true,"pluginsPathMode":"portable","singleFileLaunchMode":{"mode":"light"}}`,
		`{"openMode":"window","developerMode":true,"pluginsPathMode":"portable","singleFileLaunchMode":" LIGHT "}`,
	} {
		if e := os.WriteFile(Path(), []byte(s), 0600); e != nil {
			t.Fatal(e)
		}
		b := Read()
		if b.OpenMode != "tab" || b.SingleFileLaunchMode != SingleFileLaunchFull || !b.DeveloperMode || b.PluginsPathMode != "portable" {
			t.Fatalf("old/malformed setting affected other settings: %+v", b)
		}
		if e := SaveSingleFileLaunchMode(SingleFileLaunchLight); e != nil {
			t.Fatal(e)
		}
		bytesAfter, e := os.ReadFile(Path())
		if e != nil || !bytes.Contains(bytesAfter, []byte(`"singleFileLaunchMode": "light"`)) || SingleFileLaunchMode() != SingleFileLaunchLight {
			t.Fatalf("setting not persisted: %v", e)
		}
	}
	if e := SaveSingleFileLaunchMode("unknown"); e != nil || SingleFileLaunchMode() != SingleFileLaunchFull {
		t.Fatalf("invalid mode: %v", e)
	}
}

func TestSingleFileLaunchModeConcurrentScopedUpdates(t *testing.T) {
	isolateConfig(t)
	if e := Update(func(c *Config) {
		c.GitGuard = &GitGuard{NodeExe: "fixture", TimeoutMs: 50}
		c.PluginsPathMode = "portable"
	}); e != nil {
		t.Fatal(e)
	}
	var wg sync.WaitGroup
	wg.Go(func() {
		for n := 0; n < 15; n++ {
			if e := SaveSingleFileLaunchMode(SingleFileLaunchLight); e != nil {
				t.Error(e)
			}
		}
	})
	wg.Go(func() {
		for n := 0; n < 15; n++ {
			if e := SaveCloseAction(CloseActionTray); e != nil {
				t.Error(e)
			}
		}
	})
	wg.Go(func() {
		for n := 0; n < 15; n++ {
			if e := Update(func(c *Config) { c.DisabledPlugins = []string{"demo"}; c.DeveloperMode = true }); e != nil {
				t.Error(e)
			}
		}
	})
	wg.Wait()
	c := Read()
	if c.SingleFileLaunchMode != SingleFileLaunchLight || c.CloseAction != CloseActionTray || !c.DeveloperMode ||
		len(c.DisabledPlugins) != 1 || c.DisabledPlugins[0] != "demo" || c.PluginsPathMode != "portable" ||
		c.GitGuard == nil || c.GitGuard.NodeExe != "fixture" || c.GitGuard.TimeoutMs != 50 {
		t.Fatalf("lost concurrent setting: %+v", c)
	}
	damaged := []byte("{")
	if e := os.WriteFile(Path(), damaged, 0600); e != nil {
		t.Fatal(e)
	}
	if e := SaveSingleFileLaunchMode(SingleFileLaunchFull); e == nil {
		t.Fatal("damaged config silently replaced")
	}
	if raw, e := os.ReadFile(Path()); e != nil || !bytes.Equal(raw, damaged) {
		t.Fatalf("damaged config changed: %v", e)
	}
}
