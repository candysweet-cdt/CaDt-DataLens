package aischedule

// ai_schedule_lifecycle_test.go：调度器实例的启停契约。
//
// 这些用例覆盖的是「一个服务起没起、停没停干净」，与 ai_schedule_test.go 的功能用例分开：
// 后者验任务语义，这里验生命周期（清库可恢复、重复收口、停 ticker、启动失败）。
// 全部 t.TempDir()，不碰真实应用数据目录。

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func newLifecycleScheduler(t *testing.T) (*Scheduler, *atomic.Int64) {
	t.Helper()
	t.Setenv("AppData", t.TempDir())
	var fired atomic.Int64
	sch := NewScheduler(Deps{Emit: func(event string, _ any) {
		if event == "sched-fire" {
			fired.Add(1)
		}
	}})
	t.Cleanup(sch.Shutdown)
	return sch, &fired
}

// 清库（存储与清理）只放库句柄，不停调度：下一次 tick 必须按空库重新拉起。
// 原实现 tick 直接解引用 nil db 会 panic，这条用例钉住修复。
func TestSchedulerCloseForWipeReopensOnNextTick(t *testing.T) {
	sch, _ := newLifecycleScheduler(t)
	if err := sch.Start(); err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if _, err := sch.AIScheduleCreate(AIScheduleInput{Kind: "interval", IntervalMinutes: 5, Prompt: "x"}); err != nil {
		t.Fatalf("创建失败: %v", err)
	}
	sch.CloseForWipe()
	sch.tick() // 模拟删库后的下一秒扫描
	list, err := sch.AIScheduleList()
	if err != nil {
		t.Fatalf("清库后重开失败: %v", err)
	}
	if len(list) != 1 {
		t.Fatalf("清库后应读到内存里的任务真源，实际 %d", len(list))
	}
}

// 退出收口必须停 ticker：停掉之后即使任务已到期也不再触发；重复收口不 panic。
func TestSchedulerShutdownStopsTickerAndIsIdempotent(t *testing.T) {
	sch, fired := newLifecycleScheduler(t)
	if err := sch.Start(); err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if _, err := sch.AIScheduleCreate(AIScheduleInput{Kind: "interval", IntervalMinutes: 5, Prompt: "x"}); err != nil {
		t.Fatalf("创建失败: %v", err)
	}
	// 拨到已到期：ticker 若还在跑，下一拍就会 fire。
	sch.mu.Lock()
	sch.items[0].NextRunAt = time.Now().Add(-time.Second).UnixMilli()
	sch.mu.Unlock()
	sch.Shutdown()
	sch.Shutdown() // 幂等
	time.Sleep(1200 * time.Millisecond)
	if got := fired.Load(); got != 0 {
		t.Fatalf("Shutdown 后不应再触发，实际触发 %d 次", got)
	}
}

// 应用数据目录不可用时 Start 必须返回错误，而不是起一个永远失败的后台循环。
func TestSchedulerStartFailsOnUnusableDataDir(t *testing.T) {
	dir := t.TempDir()
	blocker := filepath.Join(dir, "not-a-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatalf("准备失败: %v", err)
	}
	t.Setenv("AppData", blocker)
	sch := NewScheduler(Deps{})
	if err := sch.Start(); err == nil {
		t.Fatal("AppData 不可用时 Start 应返回错误")
	}
	sch.Shutdown()
}
