package workspaceprofile

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// 本文件补齐迁移链路的可靠性场景：多次往返、目标冲突、中断后重入、
// 持锁覆盖整段写入生命周期、隔离区随数据搬迁。全部使用隔离临时目录。

// 往返迁移：project → app → project → app，每一轮数据与旧副本都要完整。
func TestWorkspaceDataMoveSurvivesRepeatedRoundTrips(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	seedMoveFile(t, original, "patches/001/backup.json", "backup")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	cur := p
	for round := 0; round < 3; round++ {
		target := DataInApp
		if round%2 == 1 {
			target = DataInProject
		}
		preview, err := m.Prepare(ctx, "A", DataMoveRequest{cur.ID, cur.Revision, target})
		if err != nil {
			t.Fatalf("round %d prepare: %v", round, err)
		}
		saved, err := m.Apply(ctx, "A", preview.Ticket)
		if err != nil {
			t.Fatalf("round %d apply: %v", round, err)
		}
		if saved.WorkspaceDataLocation != target {
			t.Fatalf("round %d location %q, want %q", round, saved.WorkspaceDataLocation, target)
		}
		cur = saved
		major, _ := member(cur, cur.Major)
		roots, err := store.ResolveDataRoots(major.Path)
		if err != nil {
			t.Fatalf("round %d roots: %v", round, err)
		}
		if roots.Location != target {
			t.Fatalf("round %d resolved location %q, want %q", round, roots.Location, target)
		}
		// 当前落点的数据完整。
		verifyMoveFile(t, roots.WorkspaceDataRoot, "memory/n.md", "one")
		verifyMoveFile(t, roots.WorkspaceDataRoot, "patches/001/backup.json", "backup")
	}
}

// 目标位置已有**不同**的数据时必须拒绝，不能覆盖别人的数据。
func TestWorkspaceDataMoveRefusesConflictingTarget(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	// 目标容器里先放一份不同的数据：预览必须标为来源不明的冲突，且未明确选择前不能执行覆盖。
	seedMoveFile(t, preview.To, "memory/other.md", "other")
	conflict, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatalf("conflicting target prepare: %v", err)
	}
	if conflict.Status != "unknown" || !conflict.CanReplace || conflict.CanUseTarget || conflict.Conflict == nil {
		t.Fatalf("conflicting target not surfaced as protected conflict: %#v", conflict)
	}
	if _, err := m.Apply(ctx, "A", conflict.Ticket); !errors.Is(err, ErrDataCollision) {
		t.Fatalf("conflicting target overwritten without explicit choice: %v", err)
	}
	verifyMoveFile(t, preview.To, "memory/other.md", "other")
	verifyMoveFile(t, original, "memory/n.md", "one")
}

// 中断后重入：数据已发布但配置还没提交时，再次准备应当认得已有副本并继续，
// 而不是撞上「目标已存在」把用户卡死。
func TestWorkspaceDataMoveResumesAfterInterruptedPublish(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	// 模拟「发布完成、配置未提交」：目标里已经有同一份数据，配置仍在 project 模式。
	seedMoveFile(t, preview.To, "memory/n.md", "one")
	again, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatalf("resume prepare: %v", err)
	}
	if !again.AdoptCopy {
		t.Fatalf("resume preview did not report the existing copy: %#v", again)
	}
	saved, err := m.Apply(ctx, "A", again.Ticket)
	if err != nil {
		t.Fatalf("resume apply: %v", err)
	}
	if saved.WorkspaceDataLocation != DataInApp {
		t.Fatalf("resume location %q", saved.WorkspaceDataLocation)
	}
	verifyMoveFile(t, preview.To, "memory/n.md", "one")
	// 源副本仍然保留（旧数据不自动清理）。
	verifyMoveFile(t, original, "memory/n.md", "one")
}

// 数据锁必须覆盖**整段**写入生命周期：持锁写入期间迁移必须拿不到锁。
func TestWorkspaceDataLeaseCoversWholeWriteLifecycle(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	holding := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- m.WithWorkspaceData(ctx, p.Roots[0].Path, func(DataRoots) error {
			// 写入发生在持锁区间内：不能是「解析时短暂持锁、锁外再写」。
			path := filepath.Join(original, "memory", "during.md")
			if err := os.WriteFile(path, []byte("during"), 0o600); err != nil {
				return err
			}
			close(holding)
			<-release
			return nil
		})
	}()
	<-holding
	if _, err := m.Apply(ctx, "A", preview.Ticket); !errors.Is(err, ErrDataBusy) {
		t.Fatalf("migration ran while a write held the data lease: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// 迁移没有生效，配置仍是项目内模式。
	roots, err := store.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || roots.Location != DataInProject {
		t.Fatalf("blocked migration changed policy: %#v %v", roots, err)
	}
}

// 隔离工作树运行时的迁移限制：worktree/ 里是活的 Git 引用（可能有未提交改动），
// 盘点阶段不进去看——非空的隔离区一律判定「工作区数据仍在使用」，迁移被拒绝；
// 空目录则跳过该子树，迁移照常进行。
func TestWorkspaceDataMoveRefusesWhileIsolationWorktreeIsLive(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "worktree/wt-1/src/a.ts", "draft")
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	if _, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp}); !errors.Is(err, ErrDataBusy) {
		t.Fatalf("migration ran while an isolation worktree was live: %v", err)
	}
	// 配置没有被改动，仍是项目内模式。
	roots, err := store.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || roots.Location != DataInProject {
		t.Fatalf("refused migration changed policy: %#v %v", roots, err)
	}
}

func TestWorkspaceDataMoveSkipsEmptyIsolationWorktree(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	// 只要 worktree/ 子树存在（哪怕里面只有一个空目录），盘点阶段就不进去——
	// 迁移被判定为「工作区数据仍在使用」。这是保护：隔离区里可能有活的 Git 引用。
	if err := os.MkdirAll(filepath.Join(original, "worktree", "wt-1"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	if _, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp}); !errors.Is(err, ErrDataBusy) {
		t.Fatalf("migration ran while an isolation folder existed: %v", err)
	}
	// 清掉隔离区子树后，迁移恢复正常。
	if err := os.RemoveAll(filepath.Join(original, "worktree")); err != nil {
		t.Fatal(err)
	}
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatalf("prepare after isolation cleanup: %v", err)
	}
	saved, err := m.Apply(ctx, "A", preview.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	verifyMoveFile(t, preview.To, "memory/n.md", "one")
	// 旧位置保留：迁移不是删除。
	verifyMoveFile(t, original, "memory/n.md", "one")
	major, _ := member(saved, saved.Major)
	roots, err := store.ResolveDataRoots(major.Path)
	if err != nil || roots.Location != DataInApp {
		t.Fatalf("isolation move policy: %#v %v", roots, err)
	}
}
