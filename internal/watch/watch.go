package watch

import (
	"fmt"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

// worktreeSkipPrefix AI 隔离 worktree 的固定父目录（相对监听根，正斜杠语义）。
const worktreeSkipPrefix = ".cadt/worktree"

// quietGraceDuration 静默期结束后的宽限期：内核缓冲区里可能还压着静默期间产生的通知，
// 给它们留出读出窗口，避免「操作刚结束、旧删除事件刚好读出来」又计数。
// 变量而非常量只为测试可替换（生产恒 2s）。
var quietGraceDuration = 2 * time.Second

var (
	// quietDepth 正在进行的应用自身批量目录操作数（>0 = 静默中）。
	quietDepth atomic.Int32
	// quietUntil 静默解除后的宽限截止（UnixNano）。
	quietUntil atomic.Int64
)

// ===== 静默期与事件结构（BeginQuiet / EndQuiet / quietActive / skipWorktreeEvent / watchEvent） =====
// BeginQuiet 开始一段「应用自身的批量目录操作」静默期：插件安装 / 更新 / 卸载这类
// 整目录删除再复制的动作由应用主动发起，不该被 wipe-guard 当成工作区破坏。
// 静默期内 workspace-changed 事件照常推送（UI 仍需刷新），只是 removed / present
// 两个供破坏判定用的分组被清空。
func BeginQuiet() { quietDepth.Add(1) }

// EndQuiet 结束一段静默期；归零时再保留 quietGrace 的宽限。
func EndQuiet() {
	if quietDepth.Add(-1) > 0 {
		return
	}
	quietDepth.Store(0) // 配对出错（多调了 End）时不落到负数
	quietUntil.Store(time.Now().Add(quietGraceDuration).UnixNano())
}

// quietActive 当前是否处于静默期。
func quietActive() bool {
	if quietDepth.Load() > 0 {
		return true
	}
	return time.Now().UnixNano() < quietUntil.Load()
}

// skipWorktreeEvent 过滤 AI 隔离 worktree（.cadt/worktree）内部的变更事件：worktree 是
// 给 AI 自己看的草稿区，UI 不需要刷新；且全量检出/依赖安装的事件洪峰会冲出 overflow
// （内核丢事件，前端被迫对所有打开文档 stat 一遍）。patch 回灌到主根后走正常通知路径。
// 只跳 worktree 子树——.cadt/logs、.cadt/patches 等事件量小且有意义，保持推送。
// paths 为监听根相对路径（Windows 下 ReadDirectoryChangesW 返回反斜杠）。overflow 事件
// 本身不过滤（内核已丢事件，前端有既有兜底）。
func skipWorktreeEvent(path string) bool {
	rel := strings.ToLower(strings.Trim(strings.ReplaceAll(path, "\\", "/"), "/"))
	if rel == "" {
		return false
	}
	return rel == worktreeSkipPrefix || strings.HasPrefix(rel, worktreeSkipPrefix+"/")
}

// watchEvent 单条目录通知。Removed 标记「消失」类动作（FILE_ACTION_REMOVED /
// RENAMED_OLD_NAME——文件被删或被 rename 走），与「出现/修改」类区分：wipe-guard 的
// 删除计数只认前者，原子写（temp→rename）与补丁回灌产生的是 added/renamed_new/modified，
// 几十个文件的合法写入不该计入破坏判定。Windows 实现填充本字段，其它平台恒 false。
type watchEvent struct {
	Path    string
	Removed bool
}

// ===== 工作区监听（WatchWorkspaceFor / validateWorkspaceRoot / startWorkspaceWatch / UnwatchWorkspaceFor / UnwatchAll） =====
// WatchWorkspaceFor 递归监听 owner 的工作区，变化时通过 workspace-changed 事件推
// 给前端；监听失败时前端仍保留轮询兜底。root 为空 = 停掉该归属者的监听。
// 同归属者重复调用 = 换根（替换自己的槽）；不同归属者互不影响。
func (w *Watcher) WatchWorkspaceFor(owner, root string) error {
	owner = strings.TrimSpace(owner)
	root = strings.TrimSpace(root)
	w.mu.Lock()
	if old := w.slotLocked(owner); old != nil {
		oldRoot := old.root
		stopSlotLocked(old)
		w.setSlotLocked(owner, nil)
		// 换根 / 撤监听（工作区切换或关闭）：旧根上的派生缓存立即可失效。
		w.deps.notifyWorkspaceChanged(oldRoot)
	}
	if root == "" {
		// 工作区槽撤了：登记过仓库根的窗口要为它单开一路，否则 git 刷新立刻失明
		w.reconcileGitRootLocked(owner)
		w.mu.Unlock()
		return nil
	}
	if err := validateWorkspaceRoot(root); err != nil {
		w.reconcileGitRootLocked(owner)
		w.mu.Unlock()
		return err
	}
	w.setSlotLocked(owner, w.startWorkspaceWatch(owner, root))
	w.reconcileGitRootLocked(owner)
	w.mu.Unlock()
	return nil
}

func validateWorkspaceRoot(root string) error {
	info, err := os.Stat(root)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("不是目录：%s", root)
	}
	return nil
}

func (w *Watcher) startWorkspaceWatch(owner, root string) *watchSlot {
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.logf("info", "文件监听：%s（owner=%s）", root, owner)
		// 一路监听一个合并器：内核读出的批次先按时间窗合并再推（见 batcher.go）。
		// paths 照常带全量（UI 刷新用）；removed / present 两个分组给破坏防护的删除计数——
		// 只认「消失」类动作（原子写与补丁回灌产生的是 added/modified，几十个文件的合法
		// 写入不该触发告警），present 用来把「删了又建」的替换抵掉。合并、去重与静默门
		// 都在合并器里，这里只负责把三个分组装进载荷。
		batch := newEventBatcher(func(b watchBatch) {
			w.emit("workspace-changed", map[string]interface{}{
				"root":     root,
				"paths":    b.Paths,
				"removed":  b.Removed,
				"present":  b.Present,
				"overflow": b.Overflow,
			})
			// 宿主侧派生缓存（搜索分页摘要）随文件事件立即失效，与前端事件同一批。
			w.deps.notifyWorkspaceChanged(root)
		})
		err := watchDirectory(root, stop, func(events []watchEvent, overflow bool) {
			batch.add(withoutWorktreeEvents(events), overflow)
		})
		// 换根 / 关窗前最后攒下的一批照样发出去
		batch.stop()
		if err != nil {
			w.logf("warn", "文件监听已停止（%s）：%v", root, err)
		}
	}()
	return &watchSlot{root: root, stop: stop, done: done}
}

// UnwatchWorkspaceFor 停掉指定归属者的工作区监听。
func (w *Watcher) UnwatchWorkspaceFor(owner string) {
	owner = strings.TrimSpace(owner)
	w.mu.Lock()
	old := w.slotLocked(owner)
	w.setSlotLocked(owner, nil)
	w.reconcileGitRootLocked(owner)
	w.mu.Unlock()
	stopSlotLocked(old)
}

// UnwatchAll 停掉全部监听槽（应用退出收口用）。
func (w *Watcher) UnwatchAll() {
	w.closeEditorDirectories()
	w.closeWorkspaceMemberDirectories()
	w.mu.Lock()
	slots := make([]*watchSlot, 0, len(w.slots)+len(w.wipeguardRoots)+len(w.gitRoots))
	for _, s := range w.slots {
		slots = append(slots, s)
	}
	for _, subscription := range w.wipeguardRoots {
		slots = append(slots, subscription.slot)
	}
	for _, g := range w.gitRoots {
		if g.slot != nil {
			slots = append(slots, g.slot)
		}
	}
	w.slots = map[string]*watchSlot{}
	w.wipeguardRoots = nil
	w.gitRoots = nil
	w.mu.Unlock()
	for _, s := range slots {
		stopSlotLocked(s)
	}
}
