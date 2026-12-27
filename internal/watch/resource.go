// resource.go：按资源 key 监听目录，变化时发 resource-changed。
//
// 与工作区 Watcher 相互独立：一个进程可能同时监听工作区（递归）与若干打开的
// memo / 会话目录。回调只做过滤与 emit；索引标脏等重活由 OnEvent 钩子异步处理。
package watch

import (
	"fmt"
	"os"
	"strings"
	"sync"
	"time"
)

// ResourceWatcher 按 kind+key 维护多个目录监听。
type ResourceWatcher struct {
	deps    Deps
	mu      sync.Mutex
	watches map[string]*resourceWatch
	// OnEvent 是可选的进程内钩子（如 ai-session 变更时给派生索引标脏）。
	// 它在 watcher goroutine 里被调用，实现必须自行保证不阻塞（丢 goroutine/队列）。
	OnEvent func(kind, key string, paths []string, overflow bool)
}

// resourceWatch 单条资源监听。owner 是归属者（v3 = 调用方窗口名）：两个窗口监听
// 同一资源各自持有一条，先关窗口只摘自己的，不再把后开窗口依赖的推送拆掉
// （审查第 5 项）。key 保持裸值（OnEvent / 前端消费按它过滤）。
type resourceWatch struct {
	owner string
	kind  string
	key   string
	stop  chan struct{}
	done  chan struct{}
}

// resourceID 内部登记 id：owner 为空时与旧格式一致（兼容测试）。
func resourceID(owner, kind, key string) string {
	if owner == "" {
		return kind + "|" + key
	}
	return kind + "|" + owner + "|" + key
}

// NewResourceWatcher 构造资源监听器（根壳持有一个实例；不再是包级单例）。
func NewResourceWatcher(deps Deps) *ResourceWatcher {
	return &ResourceWatcher{deps: deps, watches: map[string]*resourceWatch{}}
}

// Watch 开始监听 dir（递归），替换同 owner+kind+key 的旧监听；owner 空 = 旧格式
// 单例语义（兼容测试）。非 Windows 上系统通知不可用时 goroutine 会记一条 warn；
// 绑定仍返回 nil，前端退回 focus/轮询刷新。
func (w *ResourceWatcher) Watch(owner, kind, key, dir string) error {
	return w.watch(owner, kind, key, dir, nil, nil)
}

// MemoDirectoryChange 只携带变化类别，不携带路径或文档内容。
type MemoDirectoryChange struct {
	Document bool
	Images   bool
}

// WatchMemoDirectory 只监听调用方已绑定的便签子树；live 必须核对原窗口身份，
// 且不能在 watcher 锁内回调宿主。
func (w *ResourceWatcher) WatchMemoDirectory(owner, dir string, live func() bool, notify func(MemoDirectoryChange)) error {
	if owner == "" || live == nil || notify == nil || !Supported() {
		return fmt.Errorf("便签目录监听不可用")
	}
	return w.watch(owner, "memo-workspace", "workspace", dir, live, func(paths []string, overflow bool) {
		change := MemoDirectoryChange{Document: overflow, Images: overflow}
		for _, path := range paths {
			p := strings.ToLower(strings.ReplaceAll(path, "\\", "/"))
			change.Document = change.Document || p == "memo.json"
			change.Images = change.Images || p == "img" || strings.HasPrefix(p, "img/")
		}
		if change.Document || change.Images {
			notify(change)
		}
	})
}

func (w *ResourceWatcher) watch(owner, kind, key, dir string, live func() bool, private func([]string, bool)) error {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return fmt.Errorf("监听目录为空")
	}
	info, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("不是目录：%s", dir)
	}
	id := resourceID(owner, kind, key)
	w.mu.Lock()
	// 窗口摘除发生在 UnwatchByOwner 之前；在 watcher 锁内核对存活，可使迟到
	// 注册要么被拒绝、要么必然被随后的清理看见。
	if live != nil && !live() {
		w.mu.Unlock()
		return fmt.Errorf("便签窗口已关闭")
	}
	w.stopLocked(id)
	stop := make(chan struct{})
	done := make(chan struct{})
	slot := &resourceWatch{owner: owner, kind: kind, key: key, stop: stop, done: done}
	w.watches[id] = slot
	w.mu.Unlock()

	ready := make(chan struct{})
	startErr := make(chan error, 1)
	w.deps.logf("info", "资源监听：%s %s -> %s（owner=%s）", kind, key, dir, owner)
	go func() {
		defer close(done)
		emit := func(events []watchEvent, overflow bool) {
			paths := make([]string, 0, len(events))
			for _, e := range events {
				paths = append(paths, e.Path)
			}
			if private != nil {
				if current, err := os.Stat(dir); err == nil && os.SameFile(info, current) && live() {
					private(paths, overflow)
				}
				return
			}
			if w.OnEvent != nil {
				w.OnEvent(kind, key, paths, overflow)
			}
			w.deps.emit("resource-changed", map[string]interface{}{
				"kind":     kind,
				"key":      key,
				"paths":    paths,
				"overflow": overflow,
			})
		}
		var err error
		if private == nil {
			err = watchDirectory(dir, stop, emit)
		} else {
			err = watchDirectoryScoped(dir, true, stop, emit, func() { close(ready) })
			if err == nil {
				err = fmt.Errorf("便签目录监听已关闭")
			}
			startErr <- err
		}
		if err != nil && private == nil {
			w.deps.logf("warn", "资源监听已停止（%s %s）：%v", kind, key, err)
		}
	}()
	if private == nil {
		return nil
	}
	fail := func(err error) error {
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.watches[id] == slot {
			w.stopLocked(id)
		}
		return err
	}
	select {
	case <-ready:
		current, err := os.Stat(dir)
		if err != nil || !os.SameFile(info, current) || !live() {
			return fail(fmt.Errorf("便签窗口或目录已变化"))
		}
		return nil
	case err := <-startErr:
		return fail(err)
	case <-time.After(time.Second):
		return fail(fmt.Errorf("等待便签目录监听超时"))
	}
}

// CurrentRegistration 固定一次登记的身份。同键卸载后再挂也使旧回调失效。
func (w *ResourceWatcher) CurrentRegistration(owner, kind, key string) func() bool {
	id := resourceID(owner, kind, key)
	w.mu.Lock()
	slot := w.watches[id]
	w.mu.Unlock()
	return func() bool {
		w.mu.Lock()
		defer w.mu.Unlock()
		return slot != nil && slot == w.watches[id]
	}
}

// Unwatch 停止指定归属者的一条监听；不存在时静默。
func (w *ResourceWatcher) Unwatch(owner, kind, key string) {
	w.mu.Lock()
	w.stopLocked(resourceID(owner, kind, key))
	w.mu.Unlock()
}

// UnwatchByOwner 停掉指定归属者的全部监听（窗口关闭时只摘自己的），返回条数。
func (w *ResourceWatcher) UnwatchByOwner(owner string) int {
	if owner == "" {
		return 0
	}
	w.mu.Lock()
	ids := make([]string, 0, 2)
	for id, item := range w.watches {
		if item != nil && item.owner == owner {
			ids = append(ids, id)
		}
	}
	for _, id := range ids {
		w.stopLocked(id)
	}
	w.mu.Unlock()
	return len(ids)
}

// StopAll 停止全部监听（应用退出/测试用）。
func (w *ResourceWatcher) StopAll() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for id := range w.watches {
		w.stopLocked(id)
	}
}

func (w *ResourceWatcher) stopLocked(id string) {
	item := w.watches[id]
	if item == nil {
		return
	}
	delete(w.watches, id)
	close(item.stop)
	select {
	case <-item.done:
	case <-time.After(2 * time.Second):
	}
}
