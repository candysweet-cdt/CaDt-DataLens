package sessionstore

// lockgc_test.go：.locks/ 启动回收的判定测试（死租约 / 活租约 / 新鲜租约 / 墓碑三态）。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// stubAlive 替换存活探针：alivePID 返回 true 视为存活。测试结束恢复。
func stubAlive(t *testing.T, alivePID int) {
	t.Helper()
	old := processAliveFn
	processAliveFn = func(pid int, _ int64) bool { return pid == alivePID }
	t.Cleanup(func() { processAliveFn = old })
}

func writeLeasePair(t *testing.T, locksDir, id string, pid int, age time.Duration) {
	t.Helper()
	if err := os.MkdirAll(locksDir, 0o755); err != nil {
		t.Fatal(err)
	}
	owner, err := json.Marshal(map[string]any{
		"pid": pid, "label": "session-write", "startedAt": time.Now().Add(-age).UnixMilli(), "v": 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	leasePath := filepath.Join(locksDir, id+sessionLeaseSuffix)
	ownerPath := leasePath + ".owner"
	if err := os.WriteFile(leasePath, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ownerPath, owner, 0o644); err != nil {
		t.Fatal(err)
	}
	mtime := time.Now().Add(-age)
	if err := os.Chtimes(leasePath, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(ownerPath, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

func writeTombstone(t *testing.T, locksDir, id string, age time.Duration) {
	t.Helper()
	if err := os.MkdirAll(locksDir, 0o755); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(locksDir, id+".deleted")
	if err := os.WriteFile(p, []byte("1"), 0o644); err != nil {
		t.Fatal(err)
	}
	mtime := time.Now().Add(-age)
	if err := os.Chtimes(p, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// TestReapStaleLocks 死租约对（PID 已死 + 超 1 小时）删除；活租约、新鲜租约保留。
func TestReapStaleLocks(t *testing.T) {
	stubAlive(t, 4242)
	store := NewBucketed(t.TempDir())
	locksDir := filepath.Join(store.Root, sessionLockDirName)

	// 死租约：PID 9999 已死、2 小时前 → 应删。
	writeLeasePair(t, locksDir, "session-dead", 9999, 2*time.Hour)
	// 活租约：PID 4242 存活、2 小时前 → 应留。
	writeLeasePair(t, locksDir, "session-alive", 4242, 2*time.Hour)
	// 新鲜死租约：PID 已死但只有 10 分钟 → 年龄门槛保留。
	writeLeasePair(t, locksDir, "session-fresh", 9999, 10*time.Minute)

	res := store.ReapStaleLocks()
	if res.LeasePairs != 1 {
		t.Fatalf("LeasePairs = %d, want 1（res=%+v）", res.LeasePairs, res)
	}
	if res.KeptAlive != 1 {
		t.Fatalf("KeptAlive = %d, want 1（res=%+v）", res.KeptAlive, res)
	}
	if exists(filepath.Join(locksDir, "session-dead"+sessionLeaseSuffix)) {
		t.Fatal("死租约 lease 文件应被删")
	}
	if exists(filepath.Join(locksDir, "session-dead"+sessionLeaseSuffix+".owner")) {
		t.Fatal("死租约 owner 文件应被删")
	}
	if !exists(filepath.Join(locksDir, "session-alive"+sessionLeaseSuffix+".owner")) {
		t.Fatal("活租约不应被删")
	}
	if !exists(filepath.Join(locksDir, "session-fresh"+sessionLeaseSuffix+".owner")) {
		t.Fatal("新鲜租约不应被删")
	}
}

// TestReapStaleTombstones 过期墓碑（会话已不存在 + PID 已死 + 超 24 小时）删除；
// 新鲜墓碑、会话仍在的墓碑、owner 存活的墓碑保留。
func TestReapStaleTombstones(t *testing.T) {
	stubAlive(t, 4242)
	store := NewBucketed(t.TempDir())
	locksDir := filepath.Join(store.Root, sessionLockDirName)

	// 过期墓碑：会话不存在、无 owner、2 天前 → 应删。
	writeTombstone(t, locksDir, "session-gone-old", 48*time.Hour)
	// 新鲜墓碑：只有 1 小时 → 应留。
	writeTombstone(t, locksDir, "session-gone-fresh", time.Hour)
	// owner 存活的墓碑：2 天前但 owner PID 存活 → 应留（防复活）。
	writeTombstone(t, locksDir, "session-gone-alive", 48*time.Hour)
	writeLeasePair(t, locksDir, "session-gone-alive", 4242, 48*time.Hour)
	// 会话仍在的墓碑：异常态，绝不删。
	writeTombstone(t, locksDir, "session-still-here", 48*time.Hour)
	bucket := WorkspaceBucketKey("D:/w/alive")
	dir := filepath.Join(store.Root, bucket, "session-still-here")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	res := store.ReapStaleLocks()
	if res.Tombstones != 1 {
		t.Fatalf("Tombstones = %d, want 1（res=%+v）", res.Tombstones, res)
	}
	if exists(filepath.Join(locksDir, "session-gone-old.deleted")) {
		t.Fatal("过期墓碑应被删")
	}
	if !exists(filepath.Join(locksDir, "session-gone-fresh.deleted")) {
		t.Fatal("新鲜墓碑不应被删")
	}
	if !exists(filepath.Join(locksDir, "session-gone-alive.deleted")) {
		t.Fatal("owner 存活的墓碑不应被删")
	}
	if !exists(filepath.Join(locksDir, "session-still-here.deleted")) {
		t.Fatal("会话仍在的墓碑不应被删")
	}
}

// TestReapStaleLocksNoDir 没有 .locks 目录时安静返回零值（不建目录）。
func TestReapStaleLocksNoDir(t *testing.T) {
	store := NewBucketed(t.TempDir())
	res := store.ReapStaleLocks()
	if res.LeasePairs != 0 || res.Tombstones != 0 {
		t.Fatalf("无 .locks 应零回收：%+v", res)
	}
	if exists(filepath.Join(store.Root, sessionLockDirName)) {
		t.Fatal("回收不应创建 .locks 目录")
	}
}

// TestReapStaleLocksFlatLayout 平铺布局（aigroups）同样适用：会话目录在根下直接判存在。
func TestReapStaleLocksFlatLayout(t *testing.T) {
	stubAlive(t, 1)
	store := New(t.TempDir())
	locksDir := filepath.Join(store.Root, sessionLockDirName)
	writeTombstone(t, locksDir, "group-gone", 48*time.Hour)
	// 群目录仍在 → 墓碑保留。
	writeTombstone(t, locksDir, "group-here", 48*time.Hour)
	if err := os.MkdirAll(filepath.Join(store.Root, "group-here"), 0o755); err != nil {
		t.Fatal(err)
	}
	res := store.ReapStaleLocks()
	if res.Tombstones != 1 {
		t.Fatalf("Tombstones = %d, want 1（res=%+v）", res.Tombstones, res)
	}
	if exists(filepath.Join(locksDir, "group-gone.deleted")) {
		t.Fatal("过期墓碑应被删")
	}
	if !exists(filepath.Join(locksDir, "group-here.deleted")) {
		t.Fatal("群仍在的墓碑不应被删")
	}
}
