// gitroot.go：git 状态刷新专用的「仓库根」监听（一窗一槽，按调用方窗口键控）。
//
// 为什么需要它：窗口自己的 workspace-changed 只盯工作区根。工作区是仓库子目录时，仓库根上的
// 提交 / 切分支 / 兄弟目录改动都在监听根之外（gitdir 也在外面），实测 0 条事件——纯事件驱动
// 的 git 刷新会一直停在旧状态。前端拿到仓库根后登记这一槽。
//
// 发出的事件是 git-changed：payload.root = 仓库根（绝对路径原文），paths 相对仓库根，
// overflow 表示内核丢了事件。消费端只有 bridge/views/bridge-git.ts，分类登记在
// core/event-scope.ts。
//
// 为什么用独立事件名而不是复用 workspace-changed：同一棵树上可能还有破坏防护的多根监听
// （切走的旧根），它的消费者按 payload.root 认事件、来一条算一条。再往 workspace-changed 里
// 灌第二路，同一次删除会被数两遍。
//
// 同一棵树不开第二路：窗口的工作区槽恰好就盯着这个根时，这里不单开监听，事件走现成的
// workspace-changed（payload.root 相同，前端两个名字都认）。工作区根换走时再把这一路补上。
package watch

import (
	"errors"
	"strings"
)

// gitRootWatch 是一个窗口的仓库根登记：root 是想盯的仓库根，slot 是为它单开的那路监听。
// slot 为 nil 表示暂时由该窗口的工作区槽覆盖着（同一棵树不开第二路）。
type gitRootWatch struct {
	root string
	slot *watchSlot
}

// WatchGitRoot 登记调用方窗口要盯的 git 仓库根：同窗口重复调用 = 换根，root 为空 = 停掉。
// 不同窗口互不影响。平台不支持目录监听时返回错误——调用方据此退回轮询兜底。
func WatchGitRoot(w *Watcher, owner, root string) error {
	owner = strings.TrimSpace(owner)
	root = strings.TrimSpace(root)
	w.mu.Lock()
	defer w.mu.Unlock()
	// 先清旧登记（含单开的那路）；下面的参数检查不过时保持「已清空」而不是留半个
	if old := w.gitRoots[owner]; old != nil && old.slot != nil {
		stopSlotLocked(old.slot)
	}
	delete(w.gitRoots, owner)
	if root == "" {
		return nil
	}
	if !Supported() {
		return errors.New("当前平台不支持文件系统通知")
	}
	if err := validateWorkspaceRoot(root); err != nil {
		return err
	}
	if w.gitRoots == nil {
		w.gitRoots = map[string]*gitRootWatch{}
	}
	w.gitRoots[owner] = &gitRootWatch{root: root}
	w.reconcileGitRootLocked(owner)
	return nil
}

// UnwatchGitRoot 停掉调用方窗口的 git 仓库根监听（窗口关闭收口用）。
func UnwatchGitRoot(w *Watcher, owner string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopGitRootLocked(strings.TrimSpace(owner))
}

// stopGitRootLocked 摘掉登记与单开的那路监听（调用方持 w.mu）。
func (w *Watcher) stopGitRootLocked(owner string) {
	g := w.gitRoots[owner]
	if g == nil {
		return
	}
	if g.slot != nil {
		stopSlotLocked(g.slot)
	}
	delete(w.gitRoots, owner)
}

// reconcileGitRootLocked 按该窗口当前的工作区槽决定仓库根要不要单开一路（调用方持 w.mu）：
// 工作区槽正好盯着仓库根 → 不开；否则补开。工作区监听登记 / 撤销之后都要走一遍。
func (w *Watcher) reconcileGitRootLocked(owner string) {
	g := w.gitRoots[owner]
	if g == nil {
		return
	}
	if slot := w.slotLocked(owner); slot != nil && sameWatchRoot(slot.root, g.root) {
		if g.slot != nil {
			stopSlotLocked(g.slot)
			g.slot = nil
		}
		return
	}
	if g.slot == nil {
		g.slot = w.startGitRootWatch(owner, g.root)
	}
}

func sameWatchRoot(a, b string) bool {
	return wipeguardRootKey(a) == wipeguardRootKey(b)
}

// startGitRootWatch 起一路只服务 git 刷新的监听：与工作区监听读同一套目录通知，只是事件名
// 换成 git-changed、载荷不带破坏判定用的 removed / present 分组。
func (w *Watcher) startGitRootWatch(owner, root string) *watchSlot {
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.logf("info", "git 仓库根监听：%s（owner=%s）", root, owner)
		err := watchDirectory(root, stop, func(events []watchEvent, overflow bool) {
			paths := make([]string, 0, len(events))
			for _, e := range events {
				if skipWorktreeEvent(e.Path) {
					continue
				}
				paths = append(paths, e.Path)
			}
			if overflow || len(paths) > 0 {
				// 事件名写死成字面量：event-contract-guard 从 Go 源码的字面量发射点与前端订阅对账，
				// 经变量/常量转一手它就抽不出来了。
				w.emit("git-changed", map[string]interface{}{
					"root":     root,
					"paths":    paths,
					"overflow": overflow,
				})
			}
		})
		if err != nil {
			w.logf("warn", "git 仓库根监听已停止（%s）：%v", root, err)
		}
	}()
	return &watchSlot{root: root, stop: stop, done: done}
}
