package isolation

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// Synthesize the on-disk state at each interruption boundary. No power or
// process manipulation, and no test ever opens a non-fixture directory.
func TestPendingRecovery(t *testing.T) {
	for _, tc := range []string{"intent", "moved", "published", "third-party"} {
		t.Run(tc, func(t *testing.T) {
			m, d := fixture(t)
			write(t, d, "x", "original")
			w := add(t, m, d)
			write(t, w.Path, "x", "new")
			tree, err := m.load(d, w.Name)
			if err != nil {
				t.Fatal(err)
			}
			defer tree.close()
			c, err := tree.evaluate("x")
			if err != nil {
				t.Fatal(err)
			}
			if err = store(tree.data, c.edited, c.draft); err != nil {
				t.Fatal(err)
			}
			id := nonce()
			tmp := "cadt-recovery-" + id
			stage := ".datalens-tmp-" + id
			tree.state.Pending = &intent{Path: "x", PlanID: "fixture", Before: c.before, After: c.after, Draft: c.draft, Temporary: tmp}
			if err = save(tree.data, &tree.state); err != nil {
				t.Fatal(err)
			}
			if tc != "intent" {
				if err = tree.main.Rename("x", tmp); err != nil {
					t.Fatal(err)
				}
			}
			if tc == "published" {
				if err = exclusive(tree.main, stage, c.merged, c.after.Mode); err != nil {
					t.Fatal(err)
				}
				if err = tree.main.Link(stage, "x"); err != nil {
					t.Fatal(err)
				}
			}
			if tc == "third-party" {
				write(t, d, "x", "external")
			}
			tree.close()
			fresh := New(Deps{})
			fresh.home = m.home
			if _, err = fresh.Status(d, w.Name); err == nil {
				t.Fatal("read-only status must not perform recovery")
			}
			if tc == "moved" {
				if _, err = os.Stat(filepath.Join(d, "x")); !os.IsNotExist(err) {
					t.Fatal("unexpected status side effect")
				}
			}
			p, err := fresh.Preview(d, w.Name)
			if !canRetireOriginal && tc != "intent" {
				if err == nil {
					t.Fatal("unsupported recovery retired existing file")
				}
				readBack(t, d, tmp, "original")
				readBack(t, w.Path, "x", "new")
				return
			}
			if tc == "third-party" {
				if err == nil {
					t.Fatal("ambiguous recovery should stop")
				}
				readBack(t, d, "x", "external")
				readBack(t, d, tmp, "original")
				readBack(t, w.Path, "x", "new")
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if tc == "published" {
				if len(p.Files) != 0 {
					t.Fatal("published edit replayed", p)
				}
				readBack(t, d, "x", "new")
				if _, err = os.Stat(filepath.Join(d, stage)); !os.IsNotExist(err) {
					t.Fatal("dangling writable stage")
				}
			} else {
				readBack(t, d, "x", "original")
				if len(p.Files) != 1 || p.Files[0].Status != "ok" {
					t.Fatal("original not retryable", p)
				}
			}
			receipts := filepath.Join(fresh.home, "isolation", "v1", digest([]byte(d)), w.Name, "receipts")
			files, err := os.ReadDir(receipts)
			if err != nil || len(files) != 1 {
				t.Fatal(files, err)
			}
			raw, err := os.ReadFile(filepath.Join(receipts, files[0].Name()))
			if err != nil || !strings.Contains(string(raw), "fixture") || !strings.Contains(string(raw), w.Name) {
				t.Fatal("missing receipt")
			}
		})
	}
}

func TestLinkScopeAndStaleDirectory(t *testing.T) {
	m, d := fixture(t)
	write(t, d, "x", "original")
	link := filepath.Join(d, "linked")
	if e := os.Link(filepath.Join(d, "x"), link); e != nil {
		t.Fatal(e)
	}
	if _, e := m.Create(d, "s"); e == nil {
		t.Fatal("accepted hardlink")
	}
	if e := os.Remove(link); e != nil {
		t.Fatal(e)
	}
	if _, e := m.Create(m.home, "s"); e == nil {
		t.Fatal("private home")
	}
	w := add(t, m, d)
	if _, e := m.Create(w.Path, "nested"); e == nil {
		t.Fatal("nested snapshot")
	}
	if _, e := m.Preview(d, "../x"); e == nil {
		t.Fatal("bad ID")
	}
	if _, e := m.Preview(t.TempDir(), w.Name); e == nil {
		t.Fatal("wrong root")
	}
	write(t, w.Path, "x", "changed")
	p := preview(t, m, d, w)
	if e := os.Rename(w.Path, w.Path+"-kept"); e != nil {
		t.Fatal(e)
	}
	write(t, w.Path, "x", "changed")
	if _, e := m.Apply(d, w.Name, p.PlanID, []string{"x"}); e == nil {
		t.Fatal("accepted swapped directory")
	}
	if _, e := m.Archive(d, w.Name); e == nil {
		t.Fatal("archived unrelated directory")
	}
	readBack(t, d, "x", "original")
}

func TestReadOnlyAndRenameAfterApproval(t *testing.T) {
	m, d := fixture(t)
	write(t, d, "x", "original")
	i := add(t, m, d)
	write(t, i.Path, "x", "changed")
	p := preview(t, m, d, i)
	if !canRetireOriginal {
		assertNoRetirement(t, p)
		readBack(t, d, "x", "original")
		return
	}
	path := filepath.Join(d, "x")
	if e := os.Chmod(path, 0444); e != nil {
		t.Fatal(e)
	}
	defer os.Chmod(path, 0644)
	r, e := m.Apply(d, i.Name, p.PlanID, []string{"x"})
	if e != nil || r.Applied != 0 || r.Files[0].Status != "blocked" {
		t.Fatal(r, e)
	}
	readBack(t, d, "x", "original")
	if e = os.Chmod(path, 0644); e != nil {
		t.Fatal(e)
	}
	write(t, i.Path, "new", "new")
	p = preview(t, m, d, i)
	if e = os.Remove(filepath.Join(i.Path, "x")); e != nil {
		t.Fatal(e)
	}
	if _, e = m.Apply(d, i.Name, p.PlanID, []string{"new"}); e == nil {
		t.Fatal("published half a rename")
	}
	if _, e = os.Stat(filepath.Join(d, "new")); !os.IsNotExist(e) {
		t.Fatal(e)
	}
	readBack(t, d, "x", "original")
}

func TestParallelApplySerialized(t *testing.T) {
	m, d := fixture(t)
	write(t, d, "x", "one\nsep\ntwo\n")
	a, b := add(t, m, d), add(t, m, d)
	write(t, a.Path, "x", "ONE\nsep\ntwo\n")
	write(t, b.Path, "x", "one\nsep\nTWO\n")
	pa, pb := preview(t, m, d, a), preview(t, m, d, b)
	if !canRetireOriginal {
		assertNoRetirement(t, pa)
		assertNoRetirement(t, pb)
		readBack(t, d, "x", "one\nsep\ntwo\n")
		return
	}
	var g sync.WaitGroup
	for id, token := range map[string]string{a.Name: pa.PlanID, b.Name: pb.PlanID} {
		g.Add(1)
		go func() {
			defer g.Done()
			r, e := m.Apply(d, id, token, []string{"x"})
			if e != nil || r.Applied != 1 {
				t.Errorf("%v %v", r, e)
			}
		}()
	}
	g.Wait()
	readBack(t, d, "x", "ONE\nsep\nTWO\n")
}
