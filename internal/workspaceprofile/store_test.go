package workspaceprofile

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"datalens/internal/sessionlock"
)

func testStore(root string) Store {
	return Store{Root: root, LockWriter: func(path string) (func(), error) {
		lock, err := sessionlock.LockFile(path, 2*time.Second)
		if err != nil {
			return nil, err
		}
		return lock.Release, nil
	}}
}

func addDir(t *testing.T, parent, name string) string {
	t.Helper()
	path := filepath.Join(parent, name)
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func newRequest(name string, roots ...string) SaveRequest {
	req := SaveRequest{Name: name, Icon: "folder", Color: "default"}
	for _, path := range roots {
		req.Roots = append(req.Roots, Member{Path: path})
	}
	return req
}

func editRequest(p Profile, name string, roots ...Member) SaveRequest {
	req := SaveRequest{ID: p.ID, ExpectedRevision: p.Revision, Name: name, Icon: p.Icon, Color: p.Color, Roots: roots}
	for idx, root := range roots {
		if root.ID == p.Major {
			req.MajorIndex = idx
		}
	}
	return req
}

func TestMissingOrCorruptCatalogDoesNotWriteOnRead(t *testing.T) {
	s := testStore(t.TempDir())
	path := filepath.Join(s.Root, profileFile)
	if rows, err := s.List(); len(rows) != 0 || err != nil {
		t.Fatalf("%v, %v", rows, err)
	}
	if files, _ := os.ReadDir(s.Root); len(files) != 0 {
		t.Fatalf("list wrote %v", files)
	}
	for _, raw := range []string{`{`, `{"version":42,"workspaces":[]}`, `{"version":1,"workspaces":[]} {}`, `{"version":1,"workspaces":[],"future":true}`} {
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		dir := addDir(t, t.TempDir(), "not-a-project")
		if _, _, err := s.Save(newRequest("a", dir)); !errors.Is(err, ErrUnavailable) {
			t.Fatal(err)
		}
		got, _ := os.ReadFile(path)
		if string(got) != raw {
			t.Fatalf("configuration changed: %s", got)
		}
	}
}

func TestCreateEditRemoveAndRetire(t *testing.T) {
	f := t.TempDir()
	major, extra := addDir(t, f, "web"), addDir(t, f, "api")
	s := testStore(t.TempDir())
	p, changed, err := s.Save(newRequest("first", major, extra))
	if err != nil || !changed || p.Revision != 1 || p.Roots[1].Alias != "api" || p.Roots[0].ID != p.Major {
		t.Fatalf("%+v %v %v", p, changed, err)
	}
	again, changed, err := s.Save(newRequest("should not create another", major))
	if err != nil || changed || again.ID != p.ID {
		t.Fatalf("%+v %v %v", again, changed, err)
	}
	q, changed, err := s.Save(editRequest(p, "renamed", p.Roots[0]))
	if err != nil || !changed || q.Revision != 2 || !reflect.DeepEqual(q.RetiredAliases, []string{"api"}) {
		t.Fatalf("%+v %v %v", q, changed, err)
	}
	if _, _, err := s.Save(editRequest(p, "stale", p.Roots...)); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	r, _, err := s.Save(editRequest(q, "renamed", q.Roots[0], Member{Path: extra}))
	if err != nil || r.Roots[1].ID == p.Roots[1].ID || r.Roots[1].Alias != "api-2" {
		t.Fatalf("%+v %v", r, err)
	}
	if _, err := s.Remove(q.ID, q.Revision); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if _, err := s.Remove(r.ID, r.Revision); err != nil {
		t.Fatal(err)
	}
	fresh, _, err := s.Save(newRequest("new profile", major))
	if err != nil || fresh.ID == p.ID {
		t.Fatalf("%+v %v", fresh, err)
	}
	if _, err := s.Remove(r.ID, r.Revision); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestConcurrentCatalogWrites(t *testing.T) {
	parent := t.TempDir()
	s := testStore(t.TempDir())
	a, b := addDir(t, parent, "a"), addDir(t, parent, "b")
	var group sync.WaitGroup
	for _, p := range []string{a, b} {
		group.Go(func() {
			if _, changed, err := testStore(s.Root).Save(newRequest("a", p)); err != nil || !changed {
				t.Errorf("save: %v %v", changed, err)
			}
		})
	}
	group.Wait()
	list, err := s.List()
	if err != nil || len(list) != 2 {
		t.Fatalf("%+v %v", list, err)
	}
	req := editRequest(list[0], "latest", list[0].Roots...)
	good, bad := 0, 0
	out := make(chan error, 2)
	for _, name := range []string{"latest-a", "latest-b"} {
		group.Go(func() {
			r := req
			r.Name = name
			_, _, err := testStore(s.Root).Save(r)
			out <- err
		})
	}
	group.Wait()
	close(out)
	for err := range out {
		if err == nil {
			good++
		} else if errors.Is(err, ErrConflict) {
			bad++
		} else {
			t.Fatal(err)
		}
	}
	if good != 1 || bad != 1 {
		t.Fatalf("good=%d, conflicts=%d", good, bad)
	}
}

func TestStoreRejectsNestedRootsAndChangingMajor(t *testing.T) {
	s := testStore(t.TempDir())
	d := t.TempDir()
	child := addDir(t, d, "child")
	if _, _, err := s.Save(newRequest("nested", d, child)); !errors.Is(err, ErrOverlap) {
		t.Fatal(err)
	}
	extra := t.TempDir()
	p, _, err := s.Save(newRequest("normal", d, extra))
	if err != nil {
		t.Fatal(err)
	}
	req := editRequest(p, "new", p.Roots...)
	req.MajorIndex = 1
	if _, _, err := s.Save(req); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	req.MajorIndex = 0
	req.Roots = append([]Member{}, req.Roots...)
	req.Roots[0].Path = child
	if _, _, err := s.Save(req); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}
