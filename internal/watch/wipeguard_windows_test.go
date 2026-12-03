package watch

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestWipeguardRootReportsDeletionAfterWindowCloses(t *testing.T) {
	root := t.TempDir()
	const target = "shared.txt"
	path := filepath.Join(root, target)
	deleted := make(chan struct{}, 1)
	w := NewWatcher(Deps{Emit: func(event string, data any) {
		payload, ok := data.(map[string]any)
		if event != "workspace-changed" || !ok || payload["root"] != root {
			return
		}
		removed, _ := payload["removed"].([]string)
		if slices.Contains(removed, target) {
			select {
			case deleted <- struct{}{}:
			default:
			}
		}
	}})
	t.Cleanup(w.UnwatchAll)
	for _, owner := range []string{"main", "main-2"} {
		if err := WatchWipeguardRoot(w, owner, root); err != nil {
			t.Fatal(err)
		}
	}
	if count := ReleaseWipeguardRoots(w, "main"); count != 1 {
		t.Fatalf("关窗应摘掉一个订阅，实际 %d", count)
	}

	// 首次异步打开目录句柄前可能收不到通知，重复创建并删除直到收到事件或超时。
	tick := time.NewTicker(25 * time.Millisecond)
	defer tick.Stop()
	timeout := time.NewTimer(3 * time.Second)
	defer timeout.Stop()
	for {
		select {
		case <-tick.C:
			if err := os.WriteFile(path, []byte("change"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		case <-deleted:
			return
		case <-timeout.C:
			t.Fatal("第一个窗口关闭后，剩余窗口的目录监听未收到删除事件")
		}
	}
}
