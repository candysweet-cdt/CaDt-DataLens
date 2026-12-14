package gitinfo

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The same methods are embedded on App by Wails. Run in a test process with
// no discoverable Git; state, workspace and both drafts live in temp folders.
func TestIsolationServiceNoGit(t *testing.T) {
	cfg := t.TempDir()
	t.Setenv("APPDATA", cfg)
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv("HOME", cfg)
	t.Setenv("PATH", t.TempDir())
	if _, err := exec.LookPath("git"); err == nil {
		t.Fatal("unexpected Git")
	}
	root := t.TempDir()
	newService := func() *Service {
		s := New(Deps{})
		s.run = func(string, []string, int) (string, string, int, error) { t.Fatal("called Git"); return "", "", 1, nil }
		return s
	}
	s := newService()
	const rel = "共同文件.txt"
	write := func(d, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(d, rel), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(root, "one\n-\ntwo\n+\nthree")
	if got := s.IsolationMode(root); got != "snapshot" {
		t.Fatal(got)
	}
	a, err := s.IsolationCreate(root, "main")
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.IsolationCreate(root, "worker")
	if err != nil {
		t.Fatal(err)
	}
	if a.Path == b.Path || a.Path == root || b.Path == root {
		t.Fatal(a, b)
	}
	write(a.Path, "agentA\n-\ntwo\n+\nthree")
	write(b.Path, "one\n-\nagentB\n+\nthree")
	// Simulate restart. State and baselines must be sufficient, no live cache.
	s = newService()
	if list, err := s.IsolationList(root); err != nil || len(list) != 2 {
		t.Fatal(list, err)
	}
	if runtime.GOOS != "windows" {
		for _, id := range []string{a.Name, b.Name} {
			p, e := s.IsolationPreview(root, id)
			if e != nil || p.PlanID != "" || len(p.Files) != 1 || p.Files[0].Status != "blocked" || p.Files[0].Reason == "" {
				t.Fatal(p, e)
			}
		}
		got, e := os.ReadFile(filepath.Join(root, rel))
		if e != nil || string(got) != "one\n-\ntwo\n+\nthree" {
			t.Fatal(string(got), e)
		}
		return
	}
	for n, id := range []string{a.Name, b.Name} {
		st, err := s.IsolationStatus(root, id)
		if err != nil || st.PlanID != "" || len(st.Files) != 1 || st.Files[0].Status != "ok" {
			t.Fatal(st, err)
		}
		p, err := s.IsolationPreview(root, id)
		if err != nil || p.PlanID == "" || !strings.Contains(p.Files[0].Detail, "+agent") {
			t.Fatal(p, err)
		}
		if n == 0 {
			write(root, "one\n-\ntwo\n+\nuser")
		}
		result, err := s.IsolationApply(root, id, p.PlanID, []string{rel})
		if err != nil || result.Applied != 1 {
			t.Fatal(result, err)
		}
		if _, err = s.IsolationApply(root, id, p.PlanID, []string{rel}); err == nil {
			t.Fatal("replayed")
		}
		if st, err = s.IsolationStatus(root, id); err != nil || len(st.Files) != 0 {
			t.Fatal(st, err)
		}
	}
	got, err := os.ReadFile(filepath.Join(root, rel))
	if err != nil || string(got) != "agentA\n-\nagentB\n+\nuser" {
		t.Fatal(string(got), err)
	}
	if _, err = os.Stat(filepath.Join(root, ".git")); !os.IsNotExist(err) {
		t.Fatal("initialized git")
	}
	write(a.Path, "newer\n-\ntwo\n+\nthree")
	write(root, "later\n-\nagentB\n+\nuser")
	if d, err := s.IsolationDetail(root, a.Name, rel); err != nil || !strings.Contains(d, "+later") {
		t.Fatal(d, err)
	}
	if _, err = s.IsolationArchive(root, b.Name); err != nil {
		t.Fatal(err)
	}
	if list, err := s.IsolationList(root); err != nil || len(list) != 1 {
		t.Fatal(list, err)
	}
	if err = os.Mkdir(filepath.Join(root, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, ".git", "HEAD"), []byte(strings.Repeat("1", 40)), 0600); err != nil {
		t.Fatal(err)
	}
	if s.IsolationMode(root) != "snapshot" {
		t.Fatal("Git is missing: should not suggest git provider")
	}
}
