package watch

import (
	"path/filepath"
	"testing"
)

func TestWipeguardRootSharedByWindows(t *testing.T) {
	for _, closeWindow := range []bool{false, true} {
		name := "显式退订"
		if closeWindow {
			name = "关窗"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			alternate := filepath.ToSlash(root) + "/"
			w := NewWatcher(Deps{})
			t.Cleanup(w.UnwatchAll)
			if err := WatchWipeguardRoot(w, "main", root); err != nil {
				t.Fatal(err)
			}
			for _, owner := range []string{"main", "main-2"} {
				if err := WatchWipeguardRoot(w, owner, alternate); err != nil {
					t.Fatal(err)
				}
			}
			key := wipeguardRootKey(root)
			subscription := w.wipeguardRoots[key]
			if subscription == nil || len(w.wipeguardRoots) != 1 || len(subscription.owners) != 2 {
				t.Fatal("同一路径应只有一个监听槽，重复订阅不增加窗口计数")
			}
			stop := subscription.slot.stop
			UnwatchWipeguardRoot(w, "unknown", root)
			if closeWindow {
				if count := ReleaseWipeguardRoots(w, "main"); count != 1 {
					t.Fatalf("关窗应摘掉一个订阅，实际 %d", count)
				}
			} else {
				UnwatchWipeguardRoot(w, "main", root)
			}
			if w.wipeguardRoots[key] != subscription || len(subscription.owners) != 1 {
				t.Fatal("另一个窗口应保留原监听")
			}
			if _, ok := subscription.owners["main-2"]; !ok {
				t.Fatal("退订应保留 main-2 的订阅")
			}
			select {
			case <-stop:
				t.Fatal("还有窗口订阅时不能停止监听")
			default:
			}
			UnwatchWipeguardRoot(w, "main-2", alternate)
			if len(w.wipeguardRoots) != 0 {
				t.Fatal("最后一个订阅退出后应删除槽")
			}
			select {
			case <-stop:
			default:
				t.Fatal("最后一个订阅退出后应关闭监听")
			}
		})
	}
}

func TestWipeguardRootReleaseAll(t *testing.T) {
	w := NewWatcher(Deps{})
	roots := []string{t.TempDir(), t.TempDir(), t.TempDir()}
	t.Cleanup(w.UnwatchAll)
	for i, owner := range []string{"", "main", "main"} {
		if err := WatchWipeguardRoot(w, owner, roots[i]); err != nil {
			t.Fatal(err)
		}
	}
	if count := ReleaseWipeguardRoots(w, ""); count != 0 {
		t.Fatalf("无窗口上下文的订阅应留给调用方或应用退出清理，实际摘掉 %d", count)
	}
	if count := ReleaseWipeguardRoots(w, "main"); count != 2 {
		t.Fatalf("关窗应摘掉该窗口的两个目录，实际 %d", count)
	}
	w.UnwatchAll()
	if len(w.wipeguardRoots) != 0 {
		t.Fatal("应用退出应清理剩余的订阅")
	}
}
