//go:build windows

package watch

import (
	"datalens/internal/fileio"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func waitEditorSlots(t *testing.T, w *Watcher, size int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		w.editorMu.Lock()
		count := len(w.editorDirs)
		w.editorMu.Unlock()
		if count == size {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("editor watcher slots: got %d, want %d", count, size)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestEditorDocumentWatchOrdinaryAndAtomic(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "note.md")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(path, []byte("old!"), 0600))
	received := make(chan map[string]any, 256)
	w := NewWatcher(Deps{Emit: func(name string, data any) {
		if name == "resource-changed" {
			select {
			case received <- data.(map[string]any):
			default:
			}
		}
	}})
	t.Cleanup(w.UnwatchAll)
	wait := func(target string) {
		t.Helper()
		timer := time.NewTimer(3 * time.Second)
		defer timer.Stop()
		for {
			select {
			case e := <-received:
				if e["kind"] != "editor-documents" || e["key"] != root {
					t.Fatalf("unexpected payload: %v", e)
				}
				if target == "" && e["overflow"] == true {
					return
				}
				for _, path := range e["paths"].([]string) {
					if path == target {
						return
					}
				}
			case <-timer.C:
				t.Fatalf("missed %q", target)
			}
		}
	}
	SetEditorDirectories(w, "a", []string{root, strings.ToUpper(root)}, nil)
	SetEditorDirectories(w, "b", []string{root}, nil)
	waitEditorSlots(t, w, 1)
	wait("") // initial ready reconciliation
	must(os.WriteFile(path, []byte("new1"), 0600))
	wait("note.md")
	// Same path, bytes length and modification time, but different strong version.
	old, err := os.Stat(path)
	must(err)
	files := &fileio.Files{}
	before, err := files.GetFileStatVersion(path)
	must(err)
	ReleaseEditorDirectories(w, "a")
	waitEditorSlots(t, w, 1)
	stage := filepath.Join(root, "replace.tmp")
	must(os.WriteFile(stage, []byte("new2"), 0600))
	must(os.Chtimes(stage, old.ModTime(), old.ModTime()))
	must(os.Rename(stage, path))
	wait("note.md")
	after, err := files.GetFileStatVersion(path)
	must(err)
	if before.Version == after.Version || before.Mtime != after.Mtime || before.Size != after.Size {
		t.Fatalf("replacement fixture not valid: mtime and size must match, version must change")
	}
	ReleaseEditorDirectories(w, "b")
	waitEditorSlots(t, w, 0)
}

func TestEditorDocumentWatchCapsAndReopen(t *testing.T) {
	root := t.TempDir()
	w := NewWatcher(Deps{})
	t.Cleanup(w.UnwatchAll)
	before := runtime.NumGoroutine()
	dirs := make([]string, editorDirsTotal+16)
	for i := range dirs {
		dirs[i] = filepath.Join(root, fmt.Sprint(i))
		if err := os.Mkdir(dirs[i], 0700); err != nil {
			t.Fatal(err)
		}
	}
	for owner := 0; owner < 5; owner++ {
		i := owner * editorDirsPerWindow
		SetEditorDirectories(w, fmt.Sprint(owner), dirs[i:], nil)
	}
	waitEditorSlots(t, w, editorDirsTotal)
	for owner := 0; owner < 5; owner++ {
		ReleaseEditorDirectories(w, fmt.Sprint(owner))
	}
	waitEditorSlots(t, w, 0)
	for i := 0; i < 100; i++ {
		SetEditorDirectories(w, "rapid", []string{root}, nil)
		ReleaseEditorDirectories(w, "rapid")
	}
	SetEditorDirectories(w, "reopen", []string{root}, nil)
	waitEditorSlots(t, w, 1)
	ReleaseEditorDirectories(w, "reopen")
	waitEditorSlots(t, w, 0)
	SetEditorDirectories(w, "already closed", []string{root}, func() bool { return false })
	waitEditorSlots(t, w, 0)
	if now := runtime.NumGoroutine(); now > before+3 {
		t.Fatalf("goroutines not reclaimed: before %d now %d", before, now)
	}
}
