package windowreg

import (
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

const (
	reuseResultBudget  = 2500 * time.Millisecond
	gracefulQuitBudget = 6 * time.Second
)

// ReuseRequests 按单次请求登记回执。启动窗口、选目标和投递事件仍由宿主负责。
// 零值可用；发送前必须已登记，否则同步抵达的回执会丢失。
type ReuseRequests struct {
	seq     atomic.Uint64
	pending sync.Map // reqID → chan bool
}

func (r *ReuseRequests) Request(deliver func(id string)) bool {
	return r.request(deliver, reuseResultBudget)
}

func (r *ReuseRequests) request(deliver func(string), budget time.Duration) bool {
	id := fmt.Sprintf("reuse-%d-%d", os.Getpid(), r.seq.Add(1))
	result := make(chan bool, 1)
	r.pending.Store(id, result)
	defer r.pending.Delete(id)
	deliver(id)
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case ok := <-result:
		return ok
	case <-timer.C:
		return false
	}
}

// Resolve 只有第一个回执有效。结果槽不关闭，超时竞态中迟到的发送不会阻塞或 panic。
func (r *ReuseRequests) Resolve(id, status string) {
	if v, ok := r.pending.LoadAndDelete(id); ok {
		v.(chan bool) <- status == "ok"
	}
}

// GracefulQuit 只记录首次退出时的目标窗口；未知、重复或已超时的回执无效。
type GracefulQuit struct {
	MemoClose MemoCloseGate
	mu        sync.Mutex
	pending   map[string]struct{}
	done      chan struct{}
}

// Begin 返回 false 表示已有退出流程。先登记再广播，不持锁调用宿主。
func (q *GracefulQuit) Begin(names []string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.done != nil {
		return false
	}
	q.done = make(chan struct{})
	q.pending = make(map[string]struct{}, len(names))
	for _, name := range names {
		q.pending[name] = struct{}{}
	}
	if len(q.pending) == 0 {
		close(q.done)
	}
	return true
}

func (q *GracefulQuit) Ack(name string) {
	if name == "" {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if _, ok := q.pending[name]; !ok {
		return
	}
	delete(q.pending, name)
	if len(q.pending) == 0 {
		close(q.done)
	}
}

// Wait 等待全部目标确认，最迟 6 秒后让宿主继续原来的强制退出顺序。
func (q *GracefulQuit) Wait() { q.wait(gracefulQuitBudget) }

func (q *GracefulQuit) wait(budget time.Duration) bool {
	q.mu.Lock()
	done := q.done
	q.mu.Unlock()
	if done == nil {
		return false
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		q.mu.Lock()
		q.pending = nil
		q.mu.Unlock()
		return false
	}
}
