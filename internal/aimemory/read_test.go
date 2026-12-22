package aimemory

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAIMemoryListReadTable(t *testing.T) {
	workspace := t.TempDir()
	dir := filepath.Join(workspace, ".cadt", "memory")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "MEMORY.md"), []byte("# mem\n- a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("skip"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "big.md"), []byte(strings.Repeat("x", MaxPreviewBytes+1)), 0o644); err != nil {
		t.Fatal(err)
	}

	target := MemoryTarget{Dir: dir, Scope: "workspace", ScopeKey: "scope-a"}
	var resolveErr error
	svc := New(Deps{ResolveSettings: func(ctx context.Context, generation string) (MemoryTarget, error) {
		if resolveErr != nil {
			return MemoryTarget{}, resolveErr
		}
		return target, nil
	}})

	list, err := svc.AIMemoryList(context.Background(), "7")
	if err != nil {
		t.Fatalf("list failed: %v", err)
	}
	if list.Scope != "workspace" || len(list.Entries) != 2 {
		t.Fatalf("unexpected list: %+v", list)
	}
	var memoryID, bigID string
	for _, entry := range list.Entries {
		if entry.Name == "MEMORY.md" {
			memoryID = entry.ID
			if entry.TooLarge || entry.Size <= 0 || entry.Modified == 0 {
				t.Fatalf("unexpected entry: %+v", entry)
			}
		}
		if entry.Name == "big.md" {
			bigID = entry.ID
			if !entry.TooLarge {
				t.Fatal("oversized entry must be marked")
			}
		}
	}
	if memoryID == "" || bigID == "" || memoryID == "MEMORY.md" {
		t.Fatalf("opaque ids missing: memory=%q big=%q", memoryID, bigID)
	}
	read, err := svc.AIMemoryRead(context.Background(), "7", memoryID)
	if err != nil {
		t.Fatalf("read failed: %v", err)
	}
	if read.Name != "MEMORY.md" || read.Text != "# mem\n- a\n" || read.ID != memoryID {
		t.Fatalf("unexpected read: %+v", read)
	}
	if _, err := svc.AIMemoryRead(context.Background(), "7", bigID); err == nil {
		t.Fatal("oversized preview must be rejected")
	}
	if _, err := svc.AIMemoryRead(context.Background(), "7", "../MEMORY.md"); err == nil {
		t.Fatal("arbitrary id must be rejected")
	}

	target.ScopeKey = "scope-b"
	if _, err := svc.AIMemoryRead(context.Background(), "7", memoryID); err == nil {
		t.Fatal("old token must be rejected after workspace scope change")
	}
	target.ScopeKey = "scope-a"

	resolveErr = errors.New("stale generation")
	if _, err := svc.AIMemoryList(context.Background(), "7"); err == nil {
		t.Fatal("resolver error must propagate")
	}
	resolveErr = nil

	t.Run("missing dir empty list", func(t *testing.T) {
		target.Dir = filepath.Join(t.TempDir(), ".cadt", "memory")
		got, err := svc.AIMemoryList(context.Background(), "7")
		if err != nil || got.Scope != "workspace" || len(got.Entries) != 0 {
			t.Fatalf("missing dir: %+v %v", got, err)
		}
	})

	t.Run("nil resolver fails closed", func(t *testing.T) {
		if _, err := New(Deps{}).AIMemoryList(context.Background(), "1"); err == nil {
			t.Fatal("nil resolver must fail closed")
		}
	})
}
