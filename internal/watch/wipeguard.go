// wipeguard.go：为同一目录的多个窗口共享一个工作区监听槽。
// 订阅操作由宿主绑定调用；包级函数避免通过 Watcher 的嵌入额外暴露绑定。
package watch

import (
	"errors"
	"strings"

	"datalens/internal/pathkey"
)

type wipeguardRootWatch struct {
	slot   *watchSlot
	owners map[string]struct{}
}

func wipeguardRootKey(root string) string {
	return strings.TrimRight(pathkey.Fold(root), "/")
}

// WatchWipeguardRoot 订阅目录的 workspace-changed 事件。同一窗口重复订阅同一个目录是幂等操作。
func WatchWipeguardRoot(w *Watcher, owner, root string) error {
	root = strings.TrimSpace(root)
	if root == "" {
		return errors.New("监听根为空")
	}
	if err := validateWorkspaceRoot(root); err != nil {
		return err
	}
	key := wipeguardRootKey(root)

	w.mu.Lock()
	defer w.mu.Unlock()
	if w.wipeguardRoots == nil {
		w.wipeguardRoots = make(map[string]*wipeguardRootWatch)
	}
	subscription := w.wipeguardRoots[key]
	if subscription == nil {
		subscription = &wipeguardRootWatch{
			slot:   w.startWorkspaceWatch("wipeguard|"+key, root),
			owners: make(map[string]struct{}),
		}
		w.wipeguardRoots[key] = subscription
	}
	subscription.owners[owner] = struct{}{}
	return nil
}

// UnwatchWipeguardRoot 摘掉指定窗口的订阅。最后一个订阅者退出时关闭监听。
func UnwatchWipeguardRoot(w *Watcher, owner, root string) {
	root = strings.TrimSpace(root)
	if root == "" {
		return
	}
	key := wipeguardRootKey(root)
	w.mu.Lock()
	_, stopped := w.removeWipeguardOwnerLocked(owner, key)
	w.mu.Unlock()
	stopSlotLocked(stopped)
}

// ReleaseWipeguardRoots 关闭窗口时清理其所有订阅，返回摘掉的订阅数。
// 无窗口上下文的订阅由调用方显式退订，或在 UnwatchAll 时统一清理。
func ReleaseWipeguardRoots(w *Watcher, owner string) int {
	if owner == "" {
		return 0
	}
	var stopped []*watchSlot
	count := 0
	w.mu.Lock()
	for key := range w.wipeguardRoots {
		if removed, slot := w.removeWipeguardOwnerLocked(owner, key); removed {
			count++
			if slot != nil {
				stopped = append(stopped, slot)
			}
		}
	}
	w.mu.Unlock()
	for _, slot := range stopped {
		stopSlotLocked(slot)
	}
	return count
}

func (w *Watcher) removeWipeguardOwnerLocked(owner, key string) (bool, *watchSlot) {
	subscription := w.wipeguardRoots[key]
	if subscription == nil {
		return false, nil
	}
	if _, ok := subscription.owners[owner]; !ok {
		return false, nil
	}
	delete(subscription.owners, owner)
	if len(subscription.owners) > 0 {
		return true, nil
	}
	delete(w.wipeguardRoots, key)
	return true, subscription.slot
}
