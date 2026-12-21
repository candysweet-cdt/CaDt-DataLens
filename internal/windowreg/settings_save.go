package windowreg

import (
	"strconv"
	"sync"
	"time"
)

// SettingsCloseLedger 是前端页面结算账本的指纹：页面换代改 Generation，
// 检查集合变化递增 Revision；Present 表示本页确实持有设置写入域。
type SettingsCloseLedger struct {
	Generation string
	Revision   uint64
	Present    bool
}

// SettingsSaveGate 只负责一轮设置保存结算的串行与回执校验，没有舍弃路径。
// 超时、旧代次、错 owner、参与者变化或未应答都不能批准退出；宿主在收尾完成后显式 End。
type SettingsSaveGate[T comparable] struct {
	mu     sync.Mutex
	next   uint64
	active *SettingsSaveReview[T]
}

type SettingsSaveReview[T comparable] struct {
	ID          string
	owners      []T
	pending     map[T]struct{}
	saved       map[T]bool
	failedOwner T
	failed      bool
	closed      bool
	done        chan struct{}
}

// Begin 预留一轮单持有人审查（兼容既有调用）。零值 owner 表示本轮没有设置参与者，
// 立即完成，不等待。同时只允许一轮活动，重复退出直接拒绝而不是接管上一轮。
func (g *SettingsSaveGate[T]) Begin(owner T) (*SettingsSaveReview[T], bool) {
	var zero T
	if owner == zero {
		return g.BeginOwners(nil)
	}
	return g.BeginOwners([]T{owner})
}

// BeginOwners 预留一轮多持有人审查：所有真实持有人使用同一轮票据，
// 任一失败或未应答都不能放行；没有持有人时立即完成，不引入等待。
func (g *SettingsSaveGate[T]) BeginOwners(owners []T) (*SettingsSaveReview[T], bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active != nil {
		return nil, false
	}
	g.next++
	r := &SettingsSaveReview[T]{
		ID:      strconv.FormatUint(g.next, 10),
		pending: make(map[T]struct{}, len(owners)),
		saved:   make(map[T]bool, len(owners)),
		done:    make(chan struct{}),
	}
	for _, owner := range owners {
		var zero T
		if owner == zero {
			continue
		}
		if _, dup := r.pending[owner]; dup {
			continue
		}
		r.pending[owner] = struct{}{}
		r.owners = append(r.owners, owner)
	}
	if len(r.owners) == 0 {
		r.closed = true
		close(r.done)
	}
	g.active = r
	return r, true
}

func (g *SettingsSaveGate[T]) Active() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active != nil
}

// Vote 只接受当前轮、同一真实持有人、首次到达的 saved/failed 回执。
func (g *SettingsSaveGate[T]) Vote(owner T, id string, saved bool) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	r := g.active
	if r == nil || r.closed || r.ID != id {
		return false
	}
	if _, ok := r.pending[owner]; !ok {
		return false
	}
	delete(r.pending, owner)
	r.saved[owner] = saved
	if !saved {
		r.failedOwner = owner
		r.failed = true
		g.closeLocked(r)
		return true
	}
	if len(r.pending) == 0 {
		g.closeLocked(r)
	}
	return true
}

func (g *SettingsSaveGate[T]) closeLocked(r *SettingsSaveReview[T]) {
	if !r.closed {
		r.closed = true
		close(r.done)
	}
}

func (g *SettingsSaveGate[T]) Wait(r *SettingsSaveReview[T]) bool {
	return g.wait(r, gracefulQuitBudget)
}

// WaitFor 供宿主测试注入短预算；生产调用仍用 Wait 的既有 6 秒口径。
func (g *SettingsSaveGate[T]) WaitFor(r *SettingsSaveReview[T], budget time.Duration) bool {
	return g.wait(r, budget)
}

func (g *SettingsSaveGate[T]) wait(r *SettingsSaveReview[T], budget time.Duration) bool {
	// 已到的回执优先于超时，包括测试传入 budget=0 的情况。
	select {
	case <-r.done:
		return g.saved(r)
	default:
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-r.done:
		return g.saved(r)
	case <-timer.C:
		return false
	}
}

// Failed 区分「收到明确失败票」与「没有回执超时」，仅用于向原窗口给出正确提示。
func (g *SettingsSaveGate[T]) Failed(r *SettingsSaveReview[T]) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active == r && r.failed
}

// FailedOwner 返回本轮明确报失败的持有人；超时或无失败时 ok=false。
func (g *SettingsSaveGate[T]) FailedOwner(r *SettingsSaveReview[T]) (T, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	var zero T
	if g.active != r || !r.failed {
		return zero, false
	}
	return r.failedOwner, true
}

// Owners 返回本轮登记的持有人集合（登记顺序）。
func (g *SettingsSaveGate[T]) Owners(r *SettingsSaveReview[T]) []T {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active != r {
		return nil
	}
	return append([]T(nil), r.owners...)
}

// PendingOwners 返回尚未回执的持有人；超时后用于只唤起未应答的原窗口。
func (g *SettingsSaveGate[T]) PendingOwners(r *SettingsSaveReview[T]) map[T]bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := make(map[T]bool, len(r.pending))
	if g.active != r {
		return out
	}
	for owner := range r.pending {
		out[owner] = true
	}
	return out
}

func (g *SettingsSaveGate[T]) saved(r *SettingsSaveReview[T]) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active == r && r.closed && !r.failed && len(r.pending) == 0
}

func (g *SettingsSaveGate[T]) End(r *SettingsSaveReview[T]) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active == r {
		g.active = nil
	}
}
