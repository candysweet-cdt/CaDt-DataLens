package secondinstance

import (
	"os"
	"path/filepath"
	"testing"

	"datalens/internal/launchargs"
)

func TestDecideWithLaunchColdHotParity(t *testing.T) {
	dir := t.TempDir()
	fname := "different cwd 中文.md"
	dest := filepath.Join(dir, fname)
	if err := os.WriteFile(dest, nil, 0600); err != nil {
		t.Fatal(err)
	}
	var routed string
	deps := Deps{RouteWindowForPath: func(p string) string { routed = p; return "sender-workspace" }}
	args := []string{fname + ":6:14"}
	cold, ok, e := launchargs.LightTarget(args, dir, "light")
	hot, e2 := DecideWithLaunch(args, dir, "light", deps)
	if e != nil || e2 != nil || !ok || cold != (launchargs.OpenTarget{Path: dest, Line: 6, Column: 14}) ||
		hot.Kind != "lightEdit" || len(hot.Targets) != 1 || hot.Targets[0] != cold || routed != "" {
		t.Fatalf("cold=%+v/%v/%v hot=%+v/%v routed=%q", cold, ok, e, hot, e2, routed)
	}
	plan, err := DecideWithLaunch(append([]string{"--full"}, args...), dir, "light", deps)
	if err != nil || plan.Kind != "deliver" || len(plan.Groups) != 1 || plan.Groups[0].WindowName != "sender-workspace" ||
		len(plan.Groups[0].Targets) != 1 || plan.Groups[0].Targets[0] != cold || routed != dest {
		t.Fatalf("full override lost sender routing: %+v %q %v", plan, routed, err)
	}
	plan, err = DecideWithLaunch([]string{"--open-settings=editor", fname}, dir, "light", deps)
	if err != nil || plan.Kind != "settings" || plan.Pane != "editor" || len(plan.Targets) != 1 || plan.Targets[0].Path != dest {
		t.Fatalf("settings detached from sender path: %+v %v", plan, err)
	}
	plan, err = DecideWithLaunch([]string{fname, dir}, dir, "light", deps)
	if err != nil || plan.Kind != "deliver" || len(plan.Groups) != 1 || len(plan.Groups[0].Targets) != 2 {
		t.Fatalf("multiple targets should stay full: %+v %v", plan, err)
	}
	if _, err = DecideWithLaunch([]string{"--light", "--debug-console", fname}, dir, "full", deps); err == nil {
		t.Fatal("invalid forwarded combination accepted")
	}
	if _, err = DecideWithLaunch([]string{fname}, "not-an-absolute-path", "light", deps); err == nil {
		t.Fatal("invalid sender working directory allowed")
	}
}
