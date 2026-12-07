package gitinfo

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGitRepoRoot(t *testing.T) {
	t.Run("目录形态的 .git", func(t *testing.T) {
		root := t.TempDir()
		if err := os.Mkdir(filepath.Join(root, ".git"), 0o755); err != nil {
			t.Fatal(err)
		}
		nested := filepath.Join(root, "a", "b")
		if err := os.MkdirAll(nested, 0o755); err != nil {
			t.Fatal(err)
		}
		if got := GitRepoRoot(nested); got != root {
			t.Fatalf("got %q want %q", got, root)
		}
		if got := GitRepoRoot(root); got != root {
			t.Fatalf("自身是根：got %q", got)
		}
	})
	t.Run("文件形态的 .git（worktree / submodule）", func(t *testing.T) {
		root := t.TempDir()
		if err := os.WriteFile(filepath.Join(root, ".git"), []byte("gitdir: /elsewhere/.git/worktrees/x\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		sub := filepath.Join(root, "pkg")
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		if got := GitRepoRoot(sub); got != root {
			t.Fatalf("got %q want %q", got, root)
		}
	})
	t.Run("空输入与空白", func(t *testing.T) {
		if got := GitRepoRoot(""); got != "" {
			t.Fatalf("got %q", got)
		}
		if got := GitRepoRoot("   "); got != "" {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("尾部分隔符等价", func(t *testing.T) {
		root := t.TempDir()
		if err := os.Mkdir(filepath.Join(root, ".git"), 0o755); err != nil {
			t.Fatal(err)
		}
		if got := GitRepoRoot(root + string(filepath.Separator)); got != root {
			t.Fatalf("got %q want %q", got, root)
		}
	})
	t.Run("服务方法只是委托（绑定面用）", func(t *testing.T) {
		root := t.TempDir()
		if err := os.Mkdir(filepath.Join(root, ".git"), 0o755); err != nil {
			t.Fatal(err)
		}
		svc := &Service{}
		got, err := svc.GitRepoRootFor(filepath.Join(root, "x"))
		if err != nil {
			t.Fatalf("不该报错：%v", err)
		}
		if got != root {
			t.Fatalf("got %q want %q", got, root)
		}
		if empty, err := svc.GitRepoRootFor("  "); err != nil || empty != "" {
			t.Fatalf("空白输入应返回空串不报错：got %q err %v", empty, err)
		}
	})
}
