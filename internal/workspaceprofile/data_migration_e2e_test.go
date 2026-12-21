package workspaceprofile

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"
)

// 本文件补齐迁移链路的端到端场景：空工作区、大数据量、并发窗口、
// 源目录被替换、移除后重建重新关联。全部使用隔离临时目录，不触碰用户真实数据。

func TestWorkspaceDataMoveEmptyWorkspaceSwitchesLocation(t *testing.T) {
	store, p, original := moveFixture(t)
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if preview.Files != 0 || preview.Retained {
		t.Fatalf("empty workspace reported data: %#v", preview)
	}
	saved, err := m.Apply(ctx, "A", preview.Ticket)
	if err != nil || saved.WorkspaceDataLocation != DataInApp {
		t.Fatalf("apply: %#v %v", saved, err)
	}
	// 空工作区切换后，主目录里仍然不能出现 .cadt。
	if _, err := os.Lstat(original); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("empty workspace gained project data: %v", err)
	}
	roots, err := store.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || roots.Location != DataInApp {
		t.Fatalf("reloaded roots: %#v %v", roots, err)
	}
}

func TestWorkspaceDataMoveLargeWorkspaceKeepsEveryFile(t *testing.T) {
	store, p, original := moveFixture(t)
	const dirs, perDir = 8, 40
	for d := 0; d < dirs; d++ {
		for i := 0; i < perDir; i++ {
			seedMoveFile(t, original, fmt.Sprintf("cognition/%d/file-%03d.md", d, i), fmt.Sprintf("body-%d-%d", d, i))
		}
	}
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if preview.Files != dirs*perDir {
		t.Fatalf("file count %d, want %d", preview.Files, dirs*perDir)
	}
	saved, err := m.Apply(ctx, "A", preview.Ticket)
	if err != nil || saved.WorkspaceDataLocation != DataInApp {
		t.Fatalf("apply: %#v %v", saved, err)
	}
	for d := 0; d < dirs; d++ {
		for i := 0; i < perDir; i++ {
			name := fmt.Sprintf("cognition/%d/file-%03d.md", d, i)
			verifyMoveFile(t, original, name, fmt.Sprintf("body-%d-%d", d, i))
			verifyMoveFile(t, preview.To, name, fmt.Sprintf("body-%d-%d", d, i))
		}
	}
}

func TestWorkspaceDataMoveRefusesReplacedSourceDirectory(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	// 源数据目录被整体换掉：盘点摘要不再一致，迁移必须拒绝而不是覆盖。
	if err := os.Rename(original, original+".old"); err != nil {
		t.Fatal(err)
	}
	seedMoveFile(t, original, "memory/n.md", "two")
	if _, err := m.Apply(ctx, "A", preview.Ticket); !errors.Is(err, ErrDataChanged) {
		t.Fatalf("replaced source accepted: %v", err)
	}
	roots, err := store.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || roots.Location != DataInProject {
		t.Fatalf("refused move changed policy: %#v %v", roots, err)
	}
}

func TestWorkspaceDataMoveSerializesConcurrentWindows(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	first := moveMigrator(store, allowMoveFixture)
	second := moveMigrator(store, allowMoveFixture)
	req := DataMoveRequest{p.ID, p.Revision, DataInApp}
	one, err := first.Prepare(ctx, "window-A", req)
	if err != nil {
		t.Fatal(err)
	}
	two, err := second.Prepare(ctx, "window-B", req)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := first.Apply(ctx, "window-A", one.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	if saved.WorkspaceDataLocation != DataInApp || saved.Revision != p.Revision+1 {
		t.Fatalf("first window: %#v", saved)
	}
	// 第二个窗口的票据绑定旧修订号，必须被拒绝——不能覆盖第一个窗口的结果。
	if _, err := second.Apply(ctx, "window-B", two.Ticket); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale window applied: %v", err)
	}
	roots, err := store.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || roots.Location != DataInApp || roots.Revision != saved.Revision {
		t.Fatalf("policy after race: %#v %v", roots, err)
	}
	verifyMoveFile(t, original, "memory/n.md", "one")
	verifyMoveFile(t, one.To, "memory/n.md", "one")
}

func TestWorkspaceDataMoveKeepsExternalDataAfterRemoval(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	saved, err := m.Apply(ctx, "A", preview.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	removed, err := store.Remove(saved.ID, saved.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if removed.WorkspaceDataLocation != DataInApp {
		t.Fatalf("removal dropped the external location: %#v", removed)
	}
	// 移除配置后：同路径重建必须被拦下（数据仍挂在外置位置），且外置数据可解析。
	if _, _, err := store.Save(SaveRequest{Name: "recreated", Roots: []Member{{Path: p.Roots[0].Path}}}); !errors.Is(err, ErrDataNeedsRebind) {
		t.Fatalf("recreate did not require rebinding: %v", err)
	}
	detached, err := store.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || !detached.Detached || detached.Location != DataInApp ||
		detached.WorkspaceID != saved.ID || detached.WorkspaceDataRoot != preview.To {
		t.Fatalf("detached scope lost: %#v %v", detached, err)
	}
	verifyMoveFile(t, preview.To, "memory/n.md", "one")
}
