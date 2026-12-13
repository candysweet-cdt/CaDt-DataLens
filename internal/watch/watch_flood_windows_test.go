//go:build windows

package watch

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// floodRig 收集 Watcher 推出的 workspace-changed 载荷。
type floodRig struct {
	mu        sync.Mutex
	emits     int
	paths     map[string]bool
	overflows int
	inFlight  int
	maxFlight int
	emitDelay time.Duration // 每条发射阻塞这么久：模拟界面线程反压
}

func (r *floodRig) emit(event string, data any) {
	if event != "workspace-changed" {
		return
	}
	m, _ := data.(map[string]interface{})
	r.mu.Lock()
	r.inFlight++
	r.maxFlight = max(r.maxFlight, r.inFlight)
	r.emits++
	delay := r.emitDelay
	r.mu.Unlock()

	if delay > 0 {
		time.Sleep(delay)
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	r.inFlight--
	if m == nil {
		return
	}
	if overflow, _ := m["overflow"].(bool); overflow {
		r.overflows++
	}
	if list, ok := m["paths"].([]string); ok {
		for _, p := range list {
			r.paths[p] = true
		}
	}
}

func (r *floodRig) stats() (emits, overflows, maxFlight int, delivered map[string]bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delivered = make(map[string]bool, len(r.paths))
	for p := range r.paths {
		delivered[p] = true
	}
	return r.emits, r.overflows, r.maxFlight, delivered
}

// 批量建文件（git clone 的 checkout 阶段）时 workspace-changed 必须按合并窗口发，
// 而不是每批内核通知一条——修之前同一场景实测一路监听每秒 6000~7500 条、每条 1 个路径。
// 界面线程反压（Emit 被挡住）时：发射串行、读内核的 goroutine 不跟着卡、文件不丢。
func TestWatchWorkspaceFloodIsCoalesced(t *testing.T) {
	const files = 1500
	cases := []struct {
		name      string
		emitDelay time.Duration
	}{
		{"界面空闲", 0},
		{"界面反压每条15ms", 15 * time.Millisecond},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			rig := &floodRig{paths: map[string]bool{}, emitDelay: c.emitDelay}
			w := NewWatcher(Deps{Emit: rig.emit})
			if err := w.WatchWorkspaceFor("main", root); err != nil {
				t.Fatalf("WatchWorkspaceFor: %v", err)
			}
			defer w.UnwatchWorkspaceFor("main")
			time.Sleep(300 * time.Millisecond) // 等监听进入读循环

			rel := make([]string, 0, files)
			started := time.Now()
			payload := make([]byte, 256)
			for i := 0; i < files; i++ {
				dir := filepath.Join("pkg"+pad4(i/300), "sub"+pad4(i%300/30))
				if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
					t.Fatal(err)
				}
				name := filepath.Join(dir, "file"+pad4(i)+".txt")
				if err := os.WriteFile(filepath.Join(root, name), payload, 0o644); err != nil {
					t.Fatal(err)
				}
				rel = append(rel, name)
			}
			burst := time.Since(started)
			// 末尾一批要等一个合并窗口，再留发射与内核读出的余量
			time.Sleep(900*time.Millisecond + 20*c.emitDelay)
			w.UnwatchWorkspaceFor("main")

			emits, overflows, maxFlight, delivered := rig.stats()
			// 1500 个文件约 4500 条内核通知、几百毫秒：不合并就是几千条
			if limit := int(burst/watchBatchWindow) + 4; emits > limit {
				t.Fatalf("洪峰应合并为每窗口一条：burst=%v 实际 %d 条（上限 %d）", burst, emits, limit)
			}
			if emits == 0 {
				t.Fatal("一条事件都没发出")
			}
			if maxFlight != 1 {
				t.Fatalf("同一时刻最多一条在发射，实际峰值 %d", maxFlight)
			}
			missing := 0
			for _, name := range rel {
				if !delivered[name] {
					missing++
				}
			}
			// 内核没丢事件时每个文件都必须送到；丢了也必须标 overflow（前端据此全量刷新）
			if missing > 0 && overflows == 0 {
				t.Fatalf("%d 个文件既没送达也没标 overflow（overflows=%d）", missing, overflows)
			}
			if c.emitDelay == 0 && overflows != 0 {
				t.Fatalf("界面空闲时内核缓冲不应溢出，实际溢出 %d 次（丢 %d 个文件）", overflows, missing)
			}
			t.Logf("burst=%v emits=%d overflows=%d delivered=%d/%d", burst, emits, overflows, len(delivered), files)
		})
	}
}

func pad4(i int) string {
	const digits = "0123456789"
	return string([]byte{digits[i/1000%10], digits[i/100%10], digits[i/10%10], digits[i%10]})
}
