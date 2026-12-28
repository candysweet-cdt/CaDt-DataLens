// Package watch 工作区文件监听（Windows 读目录变化通知，其余平台报不支持）。
package watch

import (
	"sync"
	"time"
)

// watchSlot 单个归属者的监听槽（root + 停止通道）。
type watchSlot struct {
	root string
	stop chan struct{}
	done chan struct{}
}

// Watcher 文件监听器：按归属者（v3 = 调用方窗口名）键控多槽。
// v2 一窗一进程时单槽即够；v3 一进程多窗口后两个窗口各自监听自己的工作区，
// 后开窗口不得顶掉先开窗口的槽位（否则先开窗口的自动刷新失效、wipe-guard L2
// 对它的工作区静默失明——审查第 1 项）。
type Watcher struct {
	deps           Deps
	editorMu       sync.Mutex
	editorDirs     map[string]*editorDirectory
	editorClosed   bool
	members        memberWatches
	mu             sync.Mutex
	slots          map[string]*watchSlot
	wipeguardRoots map[string]*wipeguardRootWatch
	gitRoots       map[string]*gitRootWatch // git 刷新用的仓库根登记（见 gitroot.go）
}

func (w *Watcher) logf(level, format string, args ...any) { w.deps.logf(level, format, args...) }

func (w *Watcher) emit(event string, data any) { w.deps.emit(event, data) }

func (w *Watcher) slotLocked(owner string) *watchSlot {
	if w.slots == nil {
		w.slots = map[string]*watchSlot{}
	}
	return w.slots[owner]
}

func (w *Watcher) setSlotLocked(owner string, slot *watchSlot) {
	if w.slots == nil {
		w.slots = map[string]*watchSlot{}
	}
	if slot == nil {
		delete(w.slots, owner)
		return
	}
	w.slots[owner] = slot
}

// stopSlotLocked 停掉一个槽并等 goroutine 退出（最多 2s）。
func stopSlotLocked(slot *watchSlot) {
	if slot == nil || slot.stop == nil {
		return
	}
	close(slot.stop)
	slot.stop = nil
	if slot.done != nil {
		select {
		case <-slot.done:
		case <-time.After(2 * time.Second):
		}
	}
}

// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Emit 前端事件推送（根壳注入应用级广播）。
	Emit func(event string, data any)
	// Logf 诊断日志（根壳注入 writeAppLog）。
	Logf func(level, format string, args ...any)
	// OnWorkspaceChanged 工作区文件变化 / 工作区切换或关闭时的宿主回调（可选）。
	// 用于让按根缓存的派生数据（如搜索分页摘要）立即失效；不改变前端事件契约。
	OnWorkspaceChanged func(root string)
}

// notifyWorkspaceChanged 通知宿主某工作区根发生变化（root 为空不回调）。
func (d Deps) notifyWorkspaceChanged(root string) {
	if d.OnWorkspaceChanged != nil && root != "" {
		d.OnWorkspaceChanged(root)
	}
}

func (d Deps) emit(event string, data any) {
	if d.Emit != nil {
		d.Emit(event, data)
	}
}

func (d Deps) logf(level, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}

// NewWatcher 构造工作区监听器。
func NewWatcher(deps Deps) *Watcher { return &Watcher{deps: deps} }
