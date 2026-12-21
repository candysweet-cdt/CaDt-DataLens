package windowreg

import (
	"fmt"
	"os"
	"strconv"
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

// GracefulQuitTarget 是一轮最终退出确认等待的一个真实窗口实例。
// Key 由宿主按窗口对象指针派生：同名窗关闭重开是新实例，隐藏复用仍是旧实例。
type GracefulQuitTarget struct {
	Name string
	Key  string
}

// GracefulQuit 只记录当前退出轮的窗口实例；未知、重复、旧轮次或已超时的回执无效。
type GracefulQuit struct {
	MemoClose MemoCloseGate
	mu        sync.Mutex
	seq       uint64
	round     string
	pending   map[string]string // 窗口名 → 实例键
	done      chan struct{}
}

// Begin 开始一轮最终确认，返回本轮轮次标识。返回 ok=false 表示已有退出流程。
// 先登记再广播，不持锁调用宿主。
func (q *GracefulQuit) Begin(targets []GracefulQuitTarget) (string, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.done != nil {
		return "", false
	}
	q.seq++
	q.round = "quit-" + strconv.FormatUint(q.seq, 10)
	q.done = make(chan struct{})
	q.pending = make(map[string]string, len(targets))
	for _, target := range targets {
		if target.Name == "" {
			continue
		}
		if _, dup := q.pending[target.Name]; dup {
			continue
		}
		q.pending[target.Name] = target.Key
	}
	if len(q.pending) == 0 {
		close(q.done)
	}
	return q.round, true
}

// Ack 只接受当前轮、目标窗口名且实例键一致的首个回执。
func (q *GracefulQuit) Ack(round, name, key string) bool {
	if round == "" || name == "" {
		return false
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.done == nil || q.round != round {
		return false
	}
	targetKey, ok := q.pending[name]
	if !ok || targetKey != key {
		return false
	}
	delete(q.pending, name)
	if len(q.pending) == 0 {
		close(q.done)
	}
	return true
}

// CurrentRound 返回当前活动退出轮次；无活动轮次时为空。
func (q *GracefulQuit) CurrentRound() string {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.done == nil {
		return ""
	}
	return q.round
}

// Reset 仅结束匹配轮次（例如最终 ACK 已收齐但安装器启动失败，需要解冻并允许重试）。
func (q *GracefulQuit) Reset(round string) bool {
	if round == "" {
		return false
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.done == nil || q.round != round {
		return false
	}
	q.done = nil
	q.pending = nil
	q.round = ""
	return true
}

// Wait 等待全部目标确认，最迟 6 秒后取消本轮（不再强行退出）。
func (q *GracefulQuit) Wait() bool { return q.wait(gracefulQuitBudget) }

// WaitFor 供宿主测试注入短预算；生产沿用 6 秒口径，不延长超时。
func (q *GracefulQuit) WaitFor(budget time.Duration) bool { return q.wait(budget) }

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
		defer q.mu.Unlock()
		if q.done != done {
			return false
		}
		// An ACK that raced with the deadline still wins; only an incomplete round resets.
		select {
		case <-done:
			return true
		default:
		}
		q.done = nil
		q.pending = nil
		q.round = ""
		return false
	}
}
