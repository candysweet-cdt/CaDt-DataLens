package aipermissions

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAIProjectRulesReadTable(t *testing.T) {
	project := t.TempDir()
	container := filepath.Join(t.TempDir(), "workspaces", "ws-1")
	write := func(base, name, text string) {
		t.Helper()
		dir := filepath.Join(base, ".cadt")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(container, FileName, `{"version":1,"rules":[{"tool":"run_command","action":"ask"}]}`)
	write(project, FileName, `{"version":9}`)

	var resolveErr error
	var genSeen string
	svc := New(Deps{
		DataContainer: func(root string) (string, error) {
			if root != project {
				return "", errors.New("wrong root")
			}
			return container, nil
		},
		ResolveSettings: func(ctx context.Context, generation string) (string, error) {
			genSeen = generation
			if resolveErr != nil {
				return "", resolveErr
			}
			return project, nil
		},
	})

	res, err := svc.AIProjectRulesRead(context.Background(), "3")
	if err != nil {
		t.Fatalf("read failed: %v", err)
	}
	if genSeen != "3" || !res.Exists || res.DisplayPath != ".cadt/permissions.json" ||
		res.Size != int64(len(res.Text)) || !strings.Contains(res.Text, `"version":1`) {
		t.Fatalf("unexpected result: gen=%q res=%+v", genSeen, res)
	}

	resolveErr = errors.New("stale generation")
	if _, err := svc.AIProjectRulesRead(context.Background(), "3"); err == nil {
		t.Fatal("resolver rejection must propagate")
	}
	resolveErr = nil

	t.Run("missing rules file", func(t *testing.T) {
		empty := t.TempDir()
		svc2 := New(Deps{
			DataContainer:   func(string) (string, error) { return empty, nil },
			ResolveSettings: func(context.Context, string) (string, error) { return project, nil },
		})
		got, err := svc2.AIProjectRulesRead(context.Background(), "1")
		if err != nil || got.Exists || got.Text != "" || got.Size != 0 {
			t.Fatalf("missing file: %+v %v", got, err)
		}
	})

	t.Run("too large", func(t *testing.T) {
		big := t.TempDir()
		write(big, FileName, strings.Repeat("a", MaxRulesReadBytes+1))
		svc2 := New(Deps{
			DataContainer:   func(string) (string, error) { return big, nil },
			ResolveSettings: func(context.Context, string) (string, error) { return project, nil },
		})
		if _, err := svc2.AIProjectRulesRead(context.Background(), "1"); err == nil {
			t.Fatal("oversized rules must be rejected")
		}
	})

	t.Run("invalid utf8", func(t *testing.T) {
		bad := t.TempDir()
		dir := filepath.Join(bad, ".cadt")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, FileName), []byte{0xff, 0xfe}, 0o644); err != nil {
			t.Fatal(err)
		}
		svc2 := New(Deps{
			DataContainer:   func(string) (string, error) { return bad, nil },
			ResolveSettings: func(context.Context, string) (string, error) { return project, nil },
		})
		if _, err := svc2.AIProjectRulesRead(context.Background(), "1"); err == nil {
			t.Fatal("invalid utf8 rules must be rejected")
		}
	})

	t.Run("symlink escape rejected", func(t *testing.T) {
		outside := t.TempDir()
		outsideFile := filepath.Join(outside, FileName)
		if err := os.WriteFile(outsideFile, []byte(`{"version":1}`), 0o644); err != nil {
			t.Fatal(err)
		}
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, ".cadt"), 0o755); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(root, ".cadt", FileName)
		if err := os.Symlink(outsideFile, link); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		svc2 := New(Deps{
			DataContainer:   func(string) (string, error) { return root, nil },
			ResolveSettings: func(context.Context, string) (string, error) { return root, nil },
		})
		if _, err := svc2.AIProjectRulesRead(context.Background(), "1"); err == nil {
			t.Fatal("symlink rules file must be rejected")
		}
	})

	t.Run("missing resolver fails closed", func(t *testing.T) {
		if _, err := New(Deps{}).AIProjectRulesRead(context.Background(), "1"); err == nil {
			t.Fatal("nil resolver must fail closed")
		}
	})
}
