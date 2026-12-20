package appdata

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func TestReviewPhysicalPrivacy(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("APPDATA", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("HOME", dir)
	private := filepath.Join(Root(), TurnReviewDir)
	if e := os.MkdirAll(private, 0700); e != nil {
		t.Fatal(e)
	}
	body := filepath.Join(private, "receipt")
	if e := os.WriteFile(body, []byte("synthetic"), 0600); e != nil {
		t.Fatal(e)
	}
	for _, p := range []string{private, body, filepath.Join(private, "future")} {
		if !BlocksTurnReview(p, false) {
			t.Fatal("private file accessible", p)
		}
	}
	if !BlocksTurnReview(Root(), true) || BlocksTurnReview(filepath.Join(dir, "project", TurnReviewDir), false) {
		t.Fatal("ancestor or unrelated project misclassified")
	}
	alias := filepath.Join(dir, "alias")
	if e := os.Symlink(private, alias); e != nil {
		if runtime.GOOS != "windows" {
			t.Skip("symlink not available")
		}
		// A Windows directory junction, unlike a filesystem symlink, needs no
		// developer mode or elevation. Pass the fixture paths via the environment,
		// never as interpolated PowerShell source.
		cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:CADT_FIXTURE_LINK -Target $env:CADT_FIXTURE_TARGET | Out-Null")
		cmd.Env = append(os.Environ(), "CADT_FIXTURE_LINK="+alias, "CADT_FIXTURE_TARGET="+private)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("create temp junction: %v: %s", err, out)
		}
		t.Log("native temp directory junction created")
	}
	if !BlocksTurnReview(filepath.Join(alias, "receipt"), false) {
		t.Fatal("physical alias accessible")
	}
}
