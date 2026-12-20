package workspaceprofile

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func browseFixture(t *testing.T) (Store, Profile) {
	t.Helper()
	top := t.TempDir()
	web, api := addDir(t, top, "web"), addDir(t, top, "api")
	for _, dir := range []string{web, api} {
		src := addDir(t, dir, "src")
		browsePut(t, src, "config.json")
		browsePut(t, src, filepath.Base(dir)+"-only.txt")
		addDir(t, dir, ".cadt")
		addDir(t, dir, ".git")
	}
	s := testStore(t.TempDir())
	p, _, err := s.Save(newRequest("fixtures", web, api))
	if err != nil {
		t.Fatal(err)
	}
	return s, p
}

func browsePut(t *testing.T, dir, name string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestBrowseMemberIdentityAndRevocation(t *testing.T) {
	s, profile := browseFixture(t)
	for _, member := range profile.Roots {
		top := Reference{profile.ID, member.ID, ""}
		page, err := s.Browse(top, profile.Revision, 32)
		if err != nil || !reflect.DeepEqual(page.Entries, []BrowseEntry{{"src", "src", true}}) {
			t.Fatalf("top = %+v, %v", page, err)
		}
		ref := Reference{profile.ID, member.ID, "src"}
		page, err = s.Browse(ref, profile.Revision, 32)
		want := []BrowseEntry{{"config.json", "src/config.json", false}, {member.Alias + "-only.txt", "src/" + member.Alias + "-only.txt", false}}
		if member.Alias == "api" {
			want[0], want[1] = want[1], want[0]
		}
		if err != nil || page.Revision != profile.Revision || page.Reference != ref || !reflect.DeepEqual(page.Entries, want) {
			t.Fatalf("member %s = %+v, %v, want %+v", member.Alias, page, err, want)
		}
	}
	extra := Reference{profile.ID, profile.Roots[1].ID, ""}
	newer, _, err := s.Save(editRequest(profile, "edited", profile.Roots[0]))
	if err != nil {
		t.Fatal(err)
	}
	for _, revision := range []int{profile.Revision, newer.Revision} {
		if page, err := s.Browse(extra, revision, 32); !errors.Is(err, ErrConflict) || page.Entries != nil {
			t.Fatalf("revoked member: %+v %v", page, err)
		}
	}
	if _, err := s.Remove(newer.ID, newer.Revision); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Browse(Reference{newer.ID, newer.Major, ""}, newer.Revision, 32); !errors.Is(err, ErrConflict) {
		t.Fatalf("removed profile: %v", err)
	}
}

func TestBrowseRejectsUnsafeLocations(t *testing.T) {
	s, p := browseFixture(t)
	for _, item := range []struct {
		path string
		want error
	}{
		{"../web", ErrInvalid}, {"src/../.git", ErrInvalid}, {"C:/system", ErrInvalid},
		{"src\\config.json", ErrInvalid}, {".cadt", ErrBrowseProtected}, {".GIT/a", ErrBrowseProtected},
		{"src/config.json", ErrBrowseProtected}, {"src/no-such-directory", ErrBrowseOffline},
	} {
		if _, err := s.Browse(Reference{p.ID, p.Major, item.path}, p.Revision, 16); !errors.Is(err, item.want) {
			t.Errorf("%q=%v, want %v", item.path, err, item.want)
		}
	}
}

func TestBrowsePageCountIsHardBound(t *testing.T) {
	s, p := browseFixture(t)
	root := p.Roots[0].Path
	dir := addDir(t, root, "many")
	for i := range 520 {
		browsePut(t, dir, fmt.Sprintf("%04d", i))
	}
	ref := Reference{p.ID, p.Major, "many"}
	for _, check := range []struct{ limit, want int }{{0, browseDefaultLimit}, {1, 1}, {1 << 30, browseMaxLimit}} {
		page, err := s.Browse(ref, p.Revision, check.limit)
		if err != nil || !page.Truncated || len(page.Entries) != check.want {
			t.Fatalf("limit=%d has %d entries, truncated=%v: %v", check.limit, len(page.Entries), page.Truncated, err)
		}
	}
}
