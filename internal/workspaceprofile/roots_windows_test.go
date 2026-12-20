//go:build windows

package workspaceprofile

import (
	"errors"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestWindowsJunctionCannotDuplicateOrNest(t *testing.T) {
	base := t.TempDir()
	major := addDir(t, base, "major")
	sub := addDir(t, major, "sub")
	s := testStore(t.TempDir())
	for idx, target := range []string{major, sub} {
		link := filepath.Join(base, filepath.Base(target)+"-junction")
		if output, err := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
			t.Fatalf("fixture %d: %v: %s", idx, err, output)
		}
		if idx == 0 {
			p, changed, err := s.Save(newRequest("direct", major))
			if err != nil || !changed {
				t.Fatalf("direct major: %v", err)
			}
			if _, _, err := s.Save(newRequest("secondary", link)); !errors.Is(err, ErrInvalid) {
				t.Fatalf("major alias: %v", err)
			}
			if _, err := s.Remove(p.ID, p.Revision); err != nil {
				t.Fatal(err)
			}
		}
		if _, _, err := s.Save(newRequest("overlap", major, link)); !errors.Is(err, ErrOverlap) {
			t.Fatalf("fixture %d: want overlap, got %v", idx, err)
		}
	}
}
