//go:build windows

package isolation

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"datalens/internal/sessionlock"
	"golang.org/x/sys/windows"
)

// Run this test binary, not a shell/editor. The child receives only the
// scratch fixture as cwd, an ephemeral nonce, and test-private metadata.
// A normal invocation of the suite cannot turn this helper into a writer.
func TestIsolationProcessFixture(t *testing.T) {
	args := os.Args
	if len(args) < 6 || args[len(args)-5] != "--" {
		return
	}
	end := args[len(args)-4:]
	action, id, token, home := end[0], end[1], end[2], end[3]
	d, e := os.Getwd()
	if e != nil || !IsSnapshot(id) || !IsSnapshot("snap-"+token) || !contains(os.TempDir(), d) || !contains(os.TempDir(), home) {
		t.Fatal("not a temporary fixture")
	}
	readBack(t, d, ".cadt/process-"+token, id)
	root, e := os.OpenRoot(d)
	if e != nil {
		t.Fatal(e)
	}
	defer root.Close()
	switch action {
	case "hold":
		// Root.OpenFile uses FILE_SHARE_DELETE. The old code could rename
		// this file under an editor and unlink its later writes.
		f, e := root.OpenFile("x", os.O_WRONLY, 0)
		if e != nil {
			t.Fatal(e)
		}
		defer f.Close()
		fmt.Println("open")
		if _, e = io.ReadFull(os.Stdin, make([]byte, 1)); e != nil {
			t.Fatal(e)
		}
		if _, e = f.WriteString("external"); e != nil {
			t.Fatal(e)
		}
		if e = f.Sync(); e != nil {
			t.Fatal(e)
		}
	case "replace":
		// Atomic-save editors replace an inode rather than writing it.
		write(t, d, "editor.new", "external")
		if e = root.Rename("editor.new", "x"); e != nil {
			t.Fatal(e)
		}
	case "write":
		write(t, d, "x", "external")
	case "delete":
		if e = root.Remove("x"); e != nil {
			t.Fatal(e)
		}
	case "claim":
		if e = exclusive(root, "x", []byte("external"), 0644); e != nil {
			t.Fatal(e)
		}
	case "try-write-old":
		matches, e := filepath.Glob(filepath.Join(d, "cadt-recovery-*"))
		if e != nil || len(matches) != 1 {
			t.Fatal(matches, e)
		}
		f, e := root.OpenFile(filepath.Base(matches[0]), os.O_WRONLY, 0)
		if f != nil {
			f.Close()
		}
		if !errors.Is(e, windows.ERROR_SHARING_VIOLATION) {
			t.Fatal("previous inode is writable", e)
		}
	case "recover":
		m := New(Deps{})
		m.home = home
		if _, e = m.Preview(d, id); !errors.Is(e, sessionlock.ErrLocked) {
			t.Fatal("second manager entered recovery", e)
		}
		if _, e = root.Stat("x"); !os.IsNotExist(e) {
			t.Fatal("second manager restored target", e)
		}
	default:
		t.Fatal("unknown test role")
	}
}

func isolationProcess(t *testing.T, m *Manager, d string, w Info, action string) *exec.Cmd {
	t.Helper()
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	token := nonce()
	write(t, d, ".cadt/process-"+token, w.Name)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestIsolationProcessFixture$", "--", action, w.Name, token, m.home)
	cmd.Dir = d
	return cmd
}

func TestProcessWriteHandleCannotLoseLateBytes(t *testing.T) {
	m, d := fixture(t)
	write(t, d, "x", "original")
	write(t, d, "y", "initial")
	w := add(t, m, d)
	write(t, w.Path, "x", "proposed")
	write(t, w.Path, "y", "independent")
	p := preview(t, m, d, w)
	child := isolationProcess(t, m, d, w, "hold")
	out, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	in, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	child.Stderr = os.Stderr
	if err = child.Start(); err != nil {
		t.Fatal(err)
	}
	s := bufio.NewScanner(out)
	if !s.Scan() || s.Text() != "open" {
		in.Close()
		t.Fatal(s.Text(), s.Err(), child.Wait())
	}
	r, err := m.Apply(d, w.Name, p.PlanID, []string{"x", "y"})
	_, signalErr := in.Write([]byte{1})
	in.Close()
	if e := child.Wait(); e != nil || signalErr != nil {
		t.Fatal(e, signalErr)
	}
	if err != nil || r.Applied != 1 || len(r.Files) != 2 || r.Files[0].Status != "failed" || r.Files[1].Status != "applied" {
		t.Fatal(r, err)
	}
	readBack(t, d, "x", "external")
	readBack(t, d, "y", "independent")
	readBack(t, w.Path, "x", "proposed")
	again := preview(t, m, d, w)
	if len(again.Files) != 1 || again.Files[0].Path != "x" || again.Files[0].Status != "conflict" {
		t.Fatal(again)
	}
}

func TestExternalProcessAtCommitBoundaries(t *testing.T) {
	for _, tc := range []struct {
		at, action string
		ok         bool
	}{
		{"preflight", "write", false},
		{"rename", "replace", false},
		{"publish", "claim", false},
		{"receipt", "replace", false},
		{"installed", "delete", false},
		{"publish", "try-write-old", true},
		{"publish", "recover", true},
	} {
		t.Run(tc.at+"-"+tc.action, func(t *testing.T) {
			m, d := fixture(t)
			write(t, d, "x", "original")
			w := add(t, m, d)
			write(t, w.Path, "x", "proposed")
			p := preview(t, m, d, w)
			calls := 0
			m.io.boundary = func(step string) error {
				if step == tc.at {
					calls++
					child := isolationProcess(t, m, d, w, tc.action)
					if out, e := child.CombinedOutput(); e != nil {
						t.Fatalf("child: %v: %s", e, out)
					}
				}
				return nil
			}
			r, e := m.Apply(d, w.Name, p.PlanID, []string{"x"})
			if calls != 1 || e != nil || len(r.Files) != 1 || tc.ok != (r.Applied == 1) {
				t.Fatal(calls, r, e)
			}
			readBack(t, w.Path, "x", "proposed")
			meta := filepath.Join(m.home, "isolation", "v1", digest([]byte(d)), w.Name, "blobs")
			readBack(t, meta, digest([]byte("original")), "original")
			readBack(t, meta, digest([]byte("proposed")), "proposed")
			fresh := New(Deps{})
			fresh.home = m.home
			retry, e := fresh.Preview(d, w.Name)
			if tc.ok {
				if e != nil || len(retry.Files) != 0 {
					t.Fatal("lost checkpoint", retry, e)
				}
				readBack(t, d, "x", "proposed")
				return
			}
			if r.Files[0].Status != "failed" || r.Files[0].Reason == "" {
				t.Fatal(r)
			}
			if e == nil && (len(retry.Files) != 1 || retry.Files[0].Status != "conflict" || retry.PlanID != "") {
				t.Fatal("silent overwrite on recovery", retry)
			}
			if tc.action == "delete" {
				if _, err := os.Stat(filepath.Join(d, "x")); !os.IsNotExist(err) {
					t.Fatal("external deletion was reversed", err)
				}
			} else {
				readBack(t, d, "x", "external")
			}
			if (tc.at == "preflight" || tc.at == "rename") && e != nil {
				t.Fatal("unmoved intent blocked recovery", e)
			}
			if tc.at == "publish" || tc.at == "receipt" || tc.at == "installed" {
				loc, err := filepath.Glob(filepath.Join(d, "cadt-recovery-*"))
				if err != nil || len(loc) != 1 || e == nil {
					t.Fatal("missing third-version recovery stop", loc, err, e)
				}
				readBack(t, d, filepath.Base(loc[0]), "original")
			}
		})
	}
}
