// plancleanup_test.go：工作区 .cadt/plan 的只读扫描与按文件名删除。
//
// 全程在 t.TempDir() 里造工作区，回收站动作换成「记一笔再删盘」（storage_test.go 的 testEnv），
// 不碰真机的工作区、也不往回收站写东西。
package storage

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// newPlanWorkspace 造一个工作区，返回工作区根与 .cadt/plan 目录。
func newPlanWorkspace(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, ".cadt", "plan")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return root, dir
}

// writePlanFile 写一份计划文件并把 mtime 钉成固定值，便于断言「二次校验」。
func writePlanFile(t *testing.T, dir, name string, mod time.Time) int64 {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("# 计划\n\n正文\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mod, mod); err != nil {
		t.Fatal(err)
	}
	return mod.UnixMilli()
}

func TestScanPlanFilesListsOnlyRegularFiles(t *testing.T) {
	env := newTestEnv(t)
	root, dir := newPlanWorkspace(t)
	mod := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	writePlanFile(t, dir, "plan-session-a.md", mod)
	writePlanFile(t, dir, "notes.md", mod) // 非计划命名：照列，由界面标「未识别」
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}

	files, err := env.service.ScanPlanFiles(root)
	if err != nil {
		t.Fatalf("扫描失败：%v", err)
	}
	names := []string{}
	for _, f := range files {
		names = append(names, f.Name)
	}
	// 目录不列出；普通文件按名字排序
	if fmt.Sprint(names) != "[notes.md plan-session-a.md]" {
		t.Fatalf("扫描结果不符：%v", names)
	}
	if files[1].MtimeMs != mod.UnixMilli() {
		t.Fatalf("mtime 毫秒口径不符：got %d want %d", files[1].MtimeMs, mod.UnixMilli())
	}
	if files[1].Size <= 0 {
		t.Fatalf("size 未统计：%d", files[1].Size)
	}
}

func TestScanPlanFilesMissingWorkspaceOrDir(t *testing.T) {
	env := newTestEnv(t)
	if files, err := env.service.ScanPlanFiles(""); err != nil || len(files) != 0 {
		t.Fatalf("空工作区应返回空清单：%v %v", files, err)
	}
	// 工作区在、计划目录没建过：空清单且不报错（没写过计划不是错误）
	root := t.TempDir()
	if files, err := env.service.ScanPlanFiles(root); err != nil || len(files) != 0 {
		t.Fatalf("计划目录不存在应返回空清单：%v %v", files, err)
	}
}

func TestReadPlanFileUsesScannedWorkspaceAndSnapshot(t *testing.T) {
	env := newTestEnv(t)
	rootA, dirA := newPlanWorkspace(t)
	rootB, dirB := newPlanWorkspace(t)
	name := "plan-shared.md"
	mod := time.Date(2026, 11, 5, 15, 0, 0, 0, time.UTC)
	for _, entry := range []struct{ dir, text string }{
		{dirA, "# A 中文计划\n"},
		{dirB, "# B 工作区\n"},
	} {
		p := filepath.Join(entry.dir, name)
		if err := os.WriteFile(p, []byte(entry.text), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, mod, mod); err != nil {
			t.Fatal(err)
		}
	}
	got, err := env.service.ReadPlanFile(rootA, name, mod.UnixMilli())
	if err != nil || got != "# A 中文计划\n" {
		t.Fatalf("预览不应受到其他工作区的同名文件影响：%q %v", got, err)
	}
	got, err = env.service.ReadPlanFile(rootB, name, mod.UnixMilli())
	if err != nil || got != "# B 工作区\n" {
		t.Fatalf("B 的预览必须来自 B 本身：%q %v", got, err)
	}
	changed := mod.Add(time.Second)
	if err := os.Chtimes(filepath.Join(dirA, name), changed, changed); err != nil {
		t.Fatal(err)
	}
	if _, err := env.service.ReadPlanFile(rootA, name, mod.UnixMilli()); err == nil {
		t.Fatal("扫描后修改的文件必须要求重扫")
	}
}

func TestReadPlanFileRejectsUnboundedOrNonTextPreview(t *testing.T) {
	env := newTestEnv(t)
	root, dir := newPlanWorkspace(t)
	mod := time.Date(2026, 11, 5, 15, 0, 0, 0, time.UTC)
	for _, x := range []struct {
		name string
		data []byte
	}{
		{"plan-big.md", make([]byte, planPreviewMaxBytes+1)},
		{"plan-nontext.md", []byte{0, 0xff}},
		{"普通说明.md", []byte("not a plan")},
	} {
		p := filepath.Join(dir, x.name)
		if err := os.WriteFile(p, x.data, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, mod, mod); err != nil {
			t.Fatal(err)
		}
		if _, err := env.service.ReadPlanFile(root, x.name, mod.UnixMilli()); err == nil {
			t.Fatalf("必须拒绝 %s 的预览", x.name)
		}
	}
}

func TestClearPlanFilesGoesToRecycleBin(t *testing.T) {
	env := newTestEnv(t)
	root, dir := newPlanWorkspace(t)
	mod := time.Date(2026, 11, 2, 9, 30, 0, 0, time.UTC)
	mtime := writePlanFile(t, dir, "plan-session-a.md", mod)
	writePlanFile(t, dir, "plan-session-b.md", mod)

	results, err := env.service.ClearPlanFiles(root, []PlanFileRef{{Name: "plan-session-a.md", MtimeMs: mtime}})
	if err != nil {
		t.Fatalf("清除失败：%v", err)
	}
	if len(results) != 1 || results[0].Status != "deleted" {
		t.Fatalf("应删除 1 个：%+v", results)
	}
	if _, statErr := os.Lstat(filepath.Join(dir, "plan-session-a.md")); statErr == nil {
		t.Fatal("文件仍在磁盘上")
	}
	if len(env.recycled) != 1 || filepath.Base(env.recycled[0]) != "plan-session-a.md" {
		t.Fatalf("应经回收站删除：%v", env.recycled)
	}
	// 未请求的文件不受影响
	if _, statErr := os.Lstat(filepath.Join(dir, "plan-session-b.md")); statErr != nil {
		t.Fatal("未请求的文件被误删")
	}
}

func TestClearPlanFilesRejectsUnsafeNames(t *testing.T) {
	env := newTestEnv(t)
	root, dir := newPlanWorkspace(t)
	mod := time.Date(2026, 11, 3, 8, 0, 0, 0, time.UTC)
	outside := filepath.Join(root, ".cadt", "plan-evil.md")
	if err := os.WriteFile(outside, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	abs := filepath.Join(dir, "plan-session-a.md")
	writePlanFile(t, dir, "plan-session-a.md", mod)

	bad := []string{
		"../plan-session-a.md",
		"..\\plan-session-a.md",
		"plan-../a.md",
		abs,                     // 绝对路径
		"plan-.md",              // 空 slug
		"plan-a..b.md",          // 含 ..
		"notes.md",              // 非 plan 前缀
		"plan-session-a.txt",    // 非 .md
		"sub/plan-session-a.md", // 带分隔符
		"plan-session-a.md\t",   // 尾部空白经 trim 后合法名 —— 见下
	}
	items := make([]PlanFileRef, 0, len(bad))
	for _, name := range bad {
		items = append(items, PlanFileRef{Name: name, MtimeMs: mod.UnixMilli()})
	}
	results, err := env.service.ClearPlanFiles(root, items)
	if err != nil {
		t.Fatalf("批量清除不应整体报错：%v", err)
	}
	if len(results) != len(bad) {
		t.Fatalf("应逐条回报：%d vs %d", len(results), len(bad))
	}
	for i, result := range results {
		// 最后一条是「合法名 + 尾部空白」：trim 后是真实文件，且 mtime 匹配 → 应被删掉
		if i == len(bad)-1 {
			if result.Status != "deleted" {
				t.Fatalf("尾部空白应被 trim 后正常删除：%+v", result)
			}
			continue
		}
		if result.Status != "failed" {
			t.Fatalf("%q 应被拒绝，实际 %+v", bad[i], result)
		}
	}
	if _, statErr := os.Lstat(abs); statErr == nil {
		t.Fatal("工作区外的同名文件不该被删")
	}
	if _, statErr := os.Lstat(outside); statErr != nil {
		t.Fatal("越界文件被删掉了（../ 逃逸）")
	}
}

func TestClearPlanFilesSkipsChangedOrMissingFiles(t *testing.T) {
	env := newTestEnv(t)
	root, dir := newPlanWorkspace(t)
	mod := time.Date(2026, 11, 4, 7, 0, 0, 0, time.UTC)
	writePlanFile(t, dir, "plan-session-a.md", mod)

	// 传一个与磁盘不符的 mtime（模拟扫描后另一窗口写回）
	results, err := env.service.ClearPlanFiles(root, []PlanFileRef{
		{Name: "plan-session-a.md", MtimeMs: mod.UnixMilli() + 1000},
		{Name: "plan-session-missing.md", MtimeMs: mod.UnixMilli()},
		{Name: "plan-session-a.md", MtimeMs: 0},
	})
	if err != nil {
		t.Fatalf("不应整体报错：%v", err)
	}
	if results[0].Status != "skipped" || results[1].Status != "skipped" || results[2].Status != "skipped" {
		t.Fatalf("mtime 不符 / 不存在 / 未给 mtime 都应跳过：%+v", results)
	}
	if _, statErr := os.Lstat(filepath.Join(dir, "plan-session-a.md")); statErr != nil {
		t.Fatal("跳过的文件被删掉了")
	}
	if len(env.recycled) != 0 {
		t.Fatalf("跳过的不该进回收站：%v", env.recycled)
	}
}

func TestClearPlanFilesWithoutRecycleBinRefuses(t *testing.T) {
	env := newTestEnv(t)
	noBin := env.newService(false) // 模拟「平台没有回收站」
	root, dir := newPlanWorkspace(t)
	mod := time.Date(2026, 11, 5, 6, 0, 0, 0, time.UTC)
	mtime := writePlanFile(t, dir, "plan-session-a.md", mod)

	results, err := noBin.ClearPlanFiles(root, []PlanFileRef{{Name: "plan-session-a.md", MtimeMs: mtime}})
	if err != nil {
		t.Fatalf("不应整体报错：%v", err)
	}
	if results[0].Status != "failed" {
		t.Fatalf("没有回收站必须拒绝，不能降级成真删：%+v", results)
	}
	if _, statErr := os.Lstat(filepath.Join(dir, "plan-session-a.md")); statErr != nil {
		t.Fatal("拒绝之后文件不该消失")
	}
}

func TestClearPlanFilesRequiresWorkspace(t *testing.T) {
	env := newTestEnv(t)
	if _, err := env.service.ClearPlanFiles("", []PlanFileRef{{Name: "plan-a.md", MtimeMs: 1}}); err == nil {
		t.Fatal("空工作区应报错（不能去删当前工作目录下的同名文件）")
	}
}

func TestClearPlanFilesRejectsOversizedBatch(t *testing.T) {
	env := newTestEnv(t)
	root, _ := newPlanWorkspace(t)
	items := make([]PlanFileRef, planClearMaxItems+1)
	for i := range items {
		items[i] = PlanFileRef{Name: fmt.Sprintf("plan-s%03d.md", i), MtimeMs: 1}
	}
	if _, err := env.service.ClearPlanFiles(root, items); err == nil {
		t.Fatal("超过单次上限应报错")
	}
}

func TestValidPlanFileName(t *testing.T) {
	cases := map[string]bool{
		"plan-session-a.md": true,
		"plan-abc_1.2-3.md": true,
		"plan-.md":          false,
		"plan.md":           false,
		"plan-a.md.bak":     false,
		"plan-a.MD":         false,
		"Plan-a.md":         false,
		"plan-a..b.md":      false,
		"plan-a/b.md":       false,
		"plan-a\\b.md":      false,
		"plan-a b.md":       false,
		"plan-a中文.md":       false,
		"":                  false,
	}
	for name, want := range cases {
		if got := validPlanFileName(name); got != want {
			t.Fatalf("validPlanFileName(%q) = %v，期望 %v", name, got, want)
		}
	}
}
