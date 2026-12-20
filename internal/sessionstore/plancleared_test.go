// plancleared_test.go：计划「已清除」墓碑（独立标记文件）的读写与抗覆盖行为。
package sessionstore

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPlanClearedMarkerRoundTrip(t *testing.T) {
	root := t.TempDir()
	store := New(root)
	id := "session-plan-1"
	if err := os.MkdirAll(filepath.Join(root, id), 0o755); err != nil {
		t.Fatal(err)
	}
	if at, err := store.PlanClearedAt(id); err != nil || at != 0 {
		t.Fatalf("没有标记应返回 0：%d %v", at, err)
	}
	const want = int64(1764000000000)
	if at := store.MarkPlanCleared(id, want); at != want {
		t.Fatalf("写入时间戳不符：%d", at)
	}
	got, err := store.PlanClearedAt(id)
	if err != nil || got != want {
		t.Fatalf("读回时间戳不符：%d %v", got, err)
	}
	// 标记文件的落点在会话目录里（与会话同生共死）
	if _, err := os.Stat(filepath.Join(root, id, PlanClearedFileName)); err != nil {
		t.Fatalf("标记文件不在会话目录：%v", err)
	}
}

// meta.json 是整份原子替换写；墓碑是独立文件，必须不被 meta 重写冲掉（附录 B3）。
func TestPlanClearedMarkerSurvivesMetaRewrite(t *testing.T) {
	root := t.TempDir()
	store := New(root)
	id := "session-plan-2"
	dir := filepath.Join(root, id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	metaPath := filepath.Join(dir, aiSessionMetaName)
	if err := os.WriteFile(metaPath, []byte(`{"v":1,"id":"session-plan-2"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	const want = int64(1764000001000)
	if at := store.MarkPlanCleared(id, want); at != want {
		t.Fatalf("写入失败：%d", at)
	}
	// 模拟另一窗口持有旧内存态后整份重写 meta
	if err := os.WriteFile(metaPath, []byte(`{"v":1,"id":"session-plan-2","title":"旧快照"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := store.PlanClearedAt(id); err != nil || got != want {
		t.Fatalf("meta 重写把墓碑冲掉了：%d %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(dir, PlanClearedFileName)); err != nil {
		t.Fatalf("标记文件消失了：%v", err)
	}
}

func TestPlanClearedMarkerSkipsGoneSessions(t *testing.T) {
	root := t.TempDir()
	store := New(root)
	missing := "session-gone"
	if at := store.MarkPlanCleared(missing, 1764000002000); at != 0 {
		t.Fatalf("会话目录不存在应返回 0：%d", at)
	}
	if _, err := os.Stat(filepath.Join(root, missing)); err == nil {
		t.Fatal("不该为已删会话重建目录")
	}
	if at, err := store.PlanClearedAt(missing); err != nil || at != 0 {
		t.Fatalf("没有目录应返回 0：%d %v", at, err)
	}
}

func TestPlanClearedMarkBatch(t *testing.T) {
	root := t.TempDir()
	store := New(root)
	ids := []string{"session-a", "session-b", ""}
	for _, id := range ids[:2] {
		if err := os.MkdirAll(filepath.Join(root, id), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	at := store.MarkPlansCleared(ids, 1764000003000)
	if at != 1764000003000 {
		t.Fatalf("批量写入时间戳不符：%d", at)
	}
	for _, id := range ids[:2] {
		if got, err := store.PlanClearedAt(id); err != nil || got != at {
			t.Fatalf("%s 墓碑未写入：%d %v", id, got, err)
		}
	}
}

// 分桶布局下也要按 id 扫桶找到会话目录（前端拿不到目录拼法，见附录 B4）。
func TestPlanClearedMarkerBucketedStore(t *testing.T) {
	root := t.TempDir()
	store := NewBucketed(root)
	id := "session-plan-3"
	dir := filepath.Join(root, WorkspaceBucketKey(""), id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	const want = int64(1764000004000)
	if at := store.MarkPlanCleared(id, want); at != want {
		t.Fatalf("分桶写入失败：%d", at)
	}
	if got, err := store.PlanClearedAt(id); err != nil || got != want {
		t.Fatalf("分桶读回不符：%d %v", got, err)
	}
}

func TestPlanClearedRejectsInvalidSessionID(t *testing.T) {
	root := t.TempDir()
	store := New(root)
	if at, err := store.PlanClearedAt("bad/id"); err == nil || at != 0 {
		t.Fatalf("非法 id 应报错：%d %v", at, err)
	}
	if at := store.MarkPlanCleared("bad/id", 1); at != 0 {
		t.Fatalf("非法 id 不该写入：%d", at)
	}
}

// A real file-write failure is not a success receipt for the batch.
func TestPlanClearedFailedWriteDoesNotAcknowledge(t *testing.T) {
	root := t.TempDir()
	s := New(root)
	for _, id := range []string{"one", "two"} {
		if err := os.Mkdir(filepath.Join(root, id), 0755); err != nil {
			t.Fatal(err)
		}
	}
	// A directory where the marker file should be deterministically fails atomic replace on each OS.
	if err := os.Mkdir(filepath.Join(root, "two", PlanClearedFileName), 0755); err != nil {
		t.Fatal(err)
	}
	if got := s.MarkPlansCleared([]string{"one", "two"}, 123); got != 0 {
		t.Fatalf("false successful receipt %d", got)
	}
	if got, _ := s.PlanClearedAt("one"); got != 123 {
		t.Fatal("the completed first marker should remain")
	}
}
