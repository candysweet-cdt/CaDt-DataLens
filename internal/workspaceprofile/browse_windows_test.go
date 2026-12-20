//go:build windows

package workspaceprofile

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func browseJunction(t *testing.T, link, target string) {
	t.Helper()
	if output, err := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Fatalf("junction fixture: %v: %s", err, output)
	}
}

func TestBrowseWindowsRefusesJunctionTransitions(t *testing.T) {
	s, p := browseFixture(t)
	primary, secondary := p.Roots[0].Path, p.Roots[1].Path
	outside := addDir(t, t.TempDir(), "outside")
	browsePut(t, outside, "outside-only.txt")
	protected := filepath.Join(primary, ".cadt")
	browsePut(t, protected, "protected-only.txt")
	for _, item := range []struct{ name, target string }{
		{"external-junction", outside}, {"same-member-junction", protected}, {"other-member-junction", secondary},
	} {
		browseJunction(t, filepath.Join(primary, item.name), item.target)
	}
	page, err := s.Browse(Reference{p.ID, p.Major, ""}, p.Revision, 128)
	if err != nil || len(page.Entries) != 1 || page.Entries[0].Name != "src" {
		t.Fatalf("member top: %+v, %v", page, err)
	}
	for _, name := range []string{"external-junction", "same-member-junction", "other-member-junction"} {
		if page, err := s.Browse(Reference{p.ID, p.Major, name}, p.Revision, 128); !errors.Is(err, ErrBrowseProtected) || page.Entries != nil {
			t.Fatalf("junction path %q: %+v, %v", name, page, err)
		}
	}
	if err := os.Rename(secondary, secondary+"-previous"); err != nil {
		t.Fatal(err)
	}
	browseJunction(t, secondary, outside)
	if page, err := s.Browse(Reference{p.ID, p.Roots[1].ID, ""}, p.Revision, 128); !errors.Is(err, ErrBrowseProtected) || page.Entries != nil {
		t.Fatalf("replaced root: %+v, %v", page, err)
	}
}
