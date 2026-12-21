package isolation

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// All bytes stay in t.TempDir. For blob and stage we perform a real short
// write before returning ENOSPC. Other cases fail exactly one journal
// operation (or both publication and rollback). Never fill a volume.
func TestDiskFullAtPublicationBoundaries(t *testing.T) {
	if !canRetireOriginal {
		t.Skip("existing file retirement requires the NTFS guard")
	}
	for _, step := range []string{"blob", "stage", "intent", "rename", "publish", "publish-and-restore", "publish-record", "receipt", "checkpoint"} {
		t.Run(step, func(t *testing.T) {
			m, d := fixture(t)
			const before, after = "original", "new-draft"
			write(t, d, "x", before)
			w := add(t, m, d)
			write(t, w.Path, "x", after)
			p := preview(t, m, d, w)
			failures := 0
			m.io.write = func(f *os.File, b []byte) (int, error) {
				name := filepath.Base(f.Name())
				if step == "blob" && name == digest([]byte(after)) || step == "stage" && strings.HasPrefix(name, ".datalens-tmp-") {
					n, e := f.Write(b[:len(b)/2])
					if e != nil || n == 0 {
						t.Fatal(n, e)
					}
					failures++
					return n, syscall.ENOSPC
				}
				return f.Write(b)
			}
			m.io.boundary = func(op string) error {
				if op == step || step == "publish-and-restore" && (op == "publish" || op == "restore") {
					failures++
					return syscall.ENOSPC
				}
				return nil
			}
			r, e := m.Apply(d, w.Name, p.PlanID, []string{"x"})
			wantFailures := 1
			if step == "publish-and-restore" {
				wantFailures = 2
			}
			if failures != wantFailures || e != nil || r.Applied != 0 || len(r.Files) != 1 || r.Files[0].Status != "failed" || !strings.Contains(r.Files[0].Reason, syscall.ENOSPC.Error()) {
				t.Fatal("missing failure", failures, r, e)
			}
			readBack(t, w.Path, "x", after)
			meta := filepath.Join(m.home, "isolation", "v1", digest([]byte(d)), w.Name, "blobs")
			readBack(t, meta, digest([]byte(before)), before)
			if step == "blob" {
				if _, err := os.Stat(filepath.Join(meta, digest([]byte(after)))); !os.IsNotExist(err) {
					t.Fatal("partial blob was cached", err)
				}
			}
			for _, name := range []string{"x", ".datalens-tmp-*"} {
				if name == "x" && step != "publish-and-restore" {
					continue
				}
				if entries, err := filepath.Glob(filepath.Join(d, name)); err != nil || len(entries) != 0 {
					t.Fatal("unexpected entry", entries, err)
				}
			}
			published := step == "receipt" || step == "checkpoint" || step == "publish-record"
			switch {
			case published:
				readBack(t, d, "x", after)
			case step == "publish-and-restore":
				loc, err := filepath.Glob(filepath.Join(d, "cadt-recovery-*"))
				if err != nil || len(loc) != 1 {
					t.Fatal(loc, err)
				}
				readBack(t, d, filepath.Base(loc[0]), before)
			default:
				readBack(t, d, "x", before)
			}
			// A new process has no access to the old one-shot approval or IO hooks.
			fresh := New(Deps{})
			fresh.home = m.home
			again := preview(t, fresh, d, w)
			if published {
				if len(again.Files) != 0 || again.PlanID != "" {
					t.Fatal("write replayed", again)
				}
			} else {
				readBack(t, d, "x", before)
				if len(again.Files) != 1 || again.Files[0].Status != "ok" || again.PlanID == p.PlanID {
					t.Fatal(again)
				}
				apply(t, fresh, d, w, again, "x")
			}
			readBack(t, d, "x", after)
			if entries, err := filepath.Glob(filepath.Join(d, "cadt-recovery-*")); err != nil || len(entries) != 0 {
				t.Fatal("stale recovery file", entries, err)
			}
			readBack(t, meta, digest([]byte(after)), after)
		})
	}
}
