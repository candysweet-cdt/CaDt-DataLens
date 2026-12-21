package workspaceprofile

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// 本文件做**真实跨卷**迁移验证：工作区数据根与工作区项目根分处两个本地卷。
//
// 为什么必须真跨卷：发布流程是「复制到目标卷的临时目录 → 在目标卷内改名」。
// 跨卷时若误把改名写成跨卷改名（EXDEV），迁移会整体失败——这是纸面测不出来的。
// 本机没有第二个本地卷时用例直接 skip（并在报告里标明「跨盘实机验证未完成」）。

// otherVolumeTempDir 在与系统临时目录**不同**的本地卷上建一个隔离临时目录。
func otherVolumeTempDir(t *testing.T) string {
	t.Helper()
	home := filepath.VolumeName(os.TempDir())
	for _, letter := range []string{"D", "E", "F", "G", "C"} {
		if letter+":" == home {
			continue
		}
		root := letter + `:\\`
		info, err := os.Stat(root)
		if err != nil || !info.IsDir() {
			continue
		}
		dir, err := os.MkdirTemp(root, "cadt-xdisk-")
		if err != nil {
			continue
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		return dir
	}
	t.Skip("本机没有第二个可用本地卷：跨盘实机验证未完成")
	return ""
}

func TestWorkspaceDataMoveAcrossLocalVolumes(t *testing.T) {
	other := otherVolumeTempDir(t)
	home := os.TempDir()
	project, err := os.MkdirTemp(home, "cadt-xdisk-proj-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(project) })

	store := Store{Root: other, LockWriter: func(string) (func(), error) { return func() {}, nil }}
	p, _, err := store.Save(SaveRequest{Name: "xdisk", Roots: []Member{{Path: project}}})
	if err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(project, ".cadt")
	seedMoveFile(t, original, "memory/n.md", "one")
	seedMoveFile(t, original, "cognition/index/manifest.json", "graph")

	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)

	// ① 项目在系统盘 → 存储根在另一个卷：必须真的跨卷复制。
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if filepath.VolumeName(preview.To) == filepath.VolumeName(original) {
		t.Fatalf("目标与源在同一卷上（%s），跨卷用例无效", filepath.VolumeName(original))
	}
	saved, err := m.Apply(ctx, "A", preview.Ticket)
	if err != nil {
		t.Fatalf("cross-volume apply: %v", err)
	}
	if saved.WorkspaceDataLocation != DataInApp {
		t.Fatalf("location %q", saved.WorkspaceDataLocation)
	}
	verifyMoveFile(t, preview.To, "memory/n.md", "one")
	verifyMoveFile(t, preview.To, "cognition/index/manifest.json", "graph")
	// 源副本保留，迁移不是删除。
	verifyMoveFile(t, original, "memory/n.md", "one")

	// ② 删掉项目侧旧副本后再回迁：这次必须从另一个卷复制回来。
	if err := os.RemoveAll(original); err != nil {
		t.Fatal(err)
	}
	back, err := m.Prepare(ctx, "A", DataMoveRequest{saved.ID, saved.Revision, DataInProject})
	if err != nil {
		t.Fatalf("reverse prepare: %v", err)
	}
	if filepath.VolumeName(back.To) == filepath.VolumeName(back.From) {
		t.Fatalf("回迁目标与源同卷（%s），跨卷用例无效", filepath.VolumeName(back.From))
	}
	if _, err := m.Apply(ctx, "A", back.Ticket); err != nil {
		t.Fatalf("reverse cross-volume apply: %v", err)
	}
	verifyMoveFile(t, original, "memory/n.md", "one")
	verifyMoveFile(t, original, "cognition/index/manifest.json", "graph")
}