//go:build windows

package workspaceprofile

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMemberTextUsesOneCurrentMemberAndTextLimit(t *testing.T) {
	s, p := browseFixture(t)
	for _, root := range p.Roots {
		ref := Reference{p.ID, root.ID, "src/config.json"}
		text := "{\"source\":\"" + root.Alias + "\",\"sample\":\"中文\"}"
		raw := "\xef\xbb\xbf" + text
		if err := os.WriteFile(filepath.Join(root.Path, filepath.FromSlash(ref.RelativePath)), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := s.ReadMemberText(context.Background(), ref, p.Revision, len(raw))
		if err != nil || got.Text != text || got.ByteCount != len(raw) || got.Reference != ref || got.Revision != p.Revision {
			t.Fatalf("unexpected result: %+v, %v", got, err)
		}
		encoded, err := json.Marshal(got)
		if err != nil || strings.Contains(string(encoded), "absolutePath") || strings.Contains(string(encoded), "actualRoot") || strings.Contains(string(encoded), "mtime") {
			t.Fatalf("unsafe result schema: %s %v", encoded, err)
		}
		if got, err := s.ReadMemberText(context.Background(), ref, p.Revision, len(raw)-1); !errors.Is(err, ErrMemberReadLimit) || got.Text != "" {
			t.Fatalf("expected bounded read rejection: %+v %v", got, err)
		}
	}
	stale := Reference{p.ID, p.Roots[1].ID, "src/config.json"}
	next, _, err := s.Save(editRequest(p, "updated", p.Roots[0]))
	if err != nil {
		t.Fatal(err)
	}
	for _, revision := range []int{p.Revision, next.Revision} {
		if got, err := s.ReadMemberText(context.Background(), stale, revision, 128); !errors.Is(err, ErrConflict) || got.Text != "" {
			t.Fatalf("removed member unexpectedly readable: %+v %v", got, err)
		}
	}
}

func TestMemberTextRejectsNonTextAndUnsafePaths(t *testing.T) {
	s, p := browseFixture(t)
	path := p.Roots[0].Path
	for name, content := range map[string][]byte{
		"binary.bin":  {0xff, 0xfe, 0, 3},
		"control.txt": {'a', 0, 'b'},
		"large.txt":   make([]byte, memberReadMaxBytes+1),
	} {
		if err := os.WriteFile(filepath.Join(path, name), content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, item := range []struct {
		name string
		want error
	}{
		{"", ErrInvalid}, {"../outside", ErrInvalid}, {"src/../config.json", ErrInvalid}, {"file.txt:stream", ErrInvalid},
		{"NUL", ErrInvalid}, {"src", ErrMemberReadType}, {".cadt/foo", ErrBrowseProtected},
		{"binary.bin", ErrMemberReadType}, {"control.txt", ErrMemberReadType}, {"large.txt", ErrMemberReadLimit},
	} {
		ref := Reference{p.ID, p.Major, item.name}
		if got, err := s.ReadMemberText(context.Background(), ref, p.Revision, 1<<28); !errors.Is(err, item.want) || got.Text != "" {
			t.Errorf("%q: %+v %v; expected %v", item.name, got, err, item.want)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if got, err := s.ReadMemberText(ctx, Reference{p.ID, p.Major, "src/config.json"}, p.Revision, 10); !errors.Is(err, context.Canceled) || got.Text != "" {
		t.Errorf("cancelled: %+v %v", got, err)
	}
}

func TestMemberTextRejectsWindowsJunctionAndHardlink(t *testing.T) {
	s, p := browseFixture(t)
	outside := addDir(t, t.TempDir(), "outside")
	browsePut(t, outside, "secret.txt")
	main := p.Roots[0].Path
	browseJunction(t, filepath.Join(main, "external"), outside)
	// Same filesystem, different directory; a hard link has a plain regular
	// name and path but could refer to material deliberately outside the member.
	if err := os.Link(filepath.Join(outside, "secret.txt"), filepath.Join(main, "shortcut.txt")); err != nil {
		t.Fatal(err)
	}
	for _, item := range []string{"external/secret.txt", "shortcut.txt"} {
		if got, err := s.ReadMemberText(context.Background(), Reference{p.ID, p.Major, item}, p.Revision, 1024); !errors.Is(err, ErrBrowseProtected) || got.Text != "" {
			t.Errorf("%q: %+v %v", item, got, err)
		}
	}
	other := p.Roots[1].Path
	if err := os.Rename(other, other+"-previous"); err != nil {
		t.Fatal(err)
	}
	browseJunction(t, other, outside)
	if got, err := s.ReadMemberText(context.Background(), Reference{p.ID, p.Roots[1].ID, "secret.txt"}, p.Revision, 1024); !errors.Is(err, ErrBrowseProtected) || got.Text != "" {
		t.Errorf("redirected root: %+v %v", got, err)
	}
}

func TestMemberTextVerifiesHandleInsteadOfMtimeOnly(t *testing.T) {
	dir := t.TempDir()
	const name = "probe.txt"
	browsePut(t, dir, name)
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	before, err := statMemberText(root, "", name)
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, name)
	if err := os.Rename(target, target+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte(strings.Repeat("x", int(before.Size()))), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(target, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	file, err := root.Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	current, err := file.Stat()
	if err != nil || current.Size() != before.Size() || !current.ModTime().Equal(before.ModTime()) {
		t.Fatalf("invalid control fixture: %v, %v", current, err)
	}
	if err := verifyMemberTextHandle(file, target, before); !errors.Is(err, ErrMemberReadChanged) {
		t.Fatalf("accepted swapped file with identical size and mtime: %v", err)
	}
}
