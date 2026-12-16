package launchargs

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestLightTargetContracts(t *testing.T) {
	wd := t.TempDir()
	const file = "中文 文档.txt"
	dest := filepath.Join(wd, file)
	if e := os.WriteFile(dest, []byte("example"), 0600); e != nil {
		t.Fatal(e)
	}
	for _, tc := range []struct {
		name, mode string
		args       []string
		ok, fail   bool
		line, col  int
	}{
		{"default-full", "", []string{file}, false, false, 0, 0},
		{"invalid", "LIGHT", []string{file}, false, false, 0, 0},
		{"opt-in", "light", []string{file}, true, false, 0, 0},
		{"no-files", "light", nil, false, false, 0, 0},
		{"dir", "light", []string{wd}, false, false, 0, 0},
		{"multiple", "light", []string{file, file}, false, false, 0, 0},
		{"mixed", "light", []string{file, wd}, false, false, 0, 0},
		{"unresolved", "light", []string{"missing.txt:2:5"}, false, false, 0, 0},
		{"new-window", "light", []string{"--new-window", file}, false, false, 0, 0},
		{"memo", "light", []string{"--memo=note", file}, false, false, 0, 0},
		{"settings", "light", []string{"--open-settings=appearance", file}, false, false, 0, 0},
		{"session", "light", []string{"--ai-session=normal", file}, false, false, 0, 0},
		{"harness", "light", []string{"--harness", file}, false, false, 0, 0},
		{"float", "light", []string{"--ai-float", file}, false, false, 0, 0},
		{"debug", "light", []string{"--debug-console", file}, false, false, 0, 0},
		{"quit", "light", []string{"--quit"}, false, false, 0, 0},
		{"force-full", "light", []string{"--full", file}, false, false, 0, 0},
		{"force-full-new", "light", []string{"--full", "--new-window", file}, false, false, 0, 0},
		{"force-light", "full", []string{"--light", file}, true, false, 0, 0},
		{"force-empty", "full", []string{"--light"}, false, true, 0, 0},
		{"force-dir", "full", []string{"--light", wd}, false, true, 0, 0},
		{"force-missing", "full", []string{"--light", "missing"}, false, true, 0, 0},
		{"force-multiple", "full", []string{"--light", file, wd}, false, true, 0, 0},
		{"both", "light", []string{"--full", "--light", file}, false, true, 0, 0},
		{"dedicated-conflict", "full", []string{"--new-window", "--light", file}, false, true, 0, 0},
		{"dedicated-later", "full", []string{"--new-window", "--full", "--open-settings=general", file}, false, true, 0, 0},
		{"suffix", "light", []string{file + ":3:4"}, true, false, 3, 4},
		{"flags", "light", []string{"--column", "2", file, "--line=7"}, true, false, 7, 2},
		{"absolute", "full", []string{"--light", dest + ":5:2"}, true, false, 5, 2},
		{"lone-dot", "light", []string{"."}, false, false, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			target, light, e := LightTarget(tc.args, wd, tc.mode)
			if (e != nil) != tc.fail || light != tc.ok || (light && (target != (OpenTarget{Path: dest, Line: tc.line, Column: tc.col}))) {
				t.Fatalf("target=%+v light=%v err=%v", target, light, e)
			}
		})
	}
	for _, args := range [][]string{
		{"--light", dest + ":3:1"},
		{"--full"},
	} {
		if err := ValidateGUIFlags(args); err != nil {
			t.Fatal(err)
		}
	}
	for _, args := range [][]string{
		{"--light=on", dest},
		{"--light", wd},
		{"--light", dest, dest},
	} {
		if err := ValidateGUIFlags(args); err == nil {
			t.Fatalf("no CLI error for %v", args)
		}
	}
}

func TestParseOpenTargetsAtActualNames(t *testing.T) {
	wd := t.TempDir()
	fname := " two spaces 中文.txt"
	if runtime.GOOS != "windows" {
		fname += ":9" // A literal colon-suffixed filename takes precedence.
	}
	p := filepath.Join(wd, fname)
	if e := os.WriteFile(p, nil, 0600); e != nil {
		t.Fatal(e)
	}
	rel := ParseOpenTargetsAt([]string{fname, "missing.txt:2:9"}, wd)
	if len(rel) != 2 || rel[0] != (OpenTarget{Path: p}) || rel[1] != (OpenTarget{Path: filepath.Join(wd, "missing.txt"), Line: 2, Column: 9}) {
		t.Fatalf("targets=%v", rel)
	}
}

func TestLightTargetRejectsNonLocalWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows path forms")
	}
	wd := t.TempDir()
	// Lexical guard checks only: don't interact with real devices, shares or streams.
	for _, path := range []string{"C:/Con.txt", "C:/a.txt:stream", "//./pipe/fake", "//?/C:/fake.txt", "//example.invalid/test/a.txt"} {
		if localSinglePath(path) {
			t.Errorf("accepted %q", path)
		}
	}
	if path, ok := pathAt("relative.txt", wd); !ok || path != filepath.Join(wd, "relative.txt") {
		t.Fatalf("relative=%q %v", path, ok)
	}
	volume := filepath.VolumeName(wd)
	if path, ok := pathAt(volume+"relative.txt", wd); !ok || path != filepath.Join(wd, "relative.txt") {
		t.Fatalf("drive-relative=%q %v", path, ok)
	}
	if path, ok := pathAt("\\"+"relative.txt", wd); !ok || path != filepath.Join(volume+"\\", "relative.txt") {
		t.Fatalf("rooted=%q %v", path, ok)
	}
}
