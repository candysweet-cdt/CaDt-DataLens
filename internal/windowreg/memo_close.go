package windowreg

// MemoCloseGate serializes the memo preflight before any programmatic teardown.
// A non-reply can never authorize closing, and a late vote cannot authorize a retry.
import (
	"strconv"
	"sync"
	"time"
)

type MemoCloseGate struct {
	mu                      sync.Mutex
	sequence                uint64
	active                  *MemoCloseReview
	discardID, discardOwner string
	discardAppScope         bool
}

type MemoCloseReview struct {
	discardTaken bool
	discardTimer *time.Timer
	ID           string
	target       string // nonempty only when reviewing one window, never for app quit
	pending      map[string]struct{}
	failed       bool
	done         chan struct{}
	all          bool
	discard      bool
}

func (g *MemoCloseGate) Begin(names []string, single string, all bool) (*MemoCloseReview, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active != nil {
		return nil, false
	}
	g.sequence++
	r := &MemoCloseReview{ID: strconv.FormatUint(g.sequence, 10), target: single, all: all,
		pending: make(map[string]struct{}, len(names)), done: make(chan struct{})}
	for _, name := range names {
		if name != "" {
			r.pending[name] = struct{}{}
		}
	}
	if len(r.pending) == 0 {
		close(r.done)
	}
	g.discardID, g.discardOwner = "", ""
	g.active = r
	return r, true
}

func (g *MemoCloseGate) Vote(window, id string, saved bool) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	r := g.active
	if r == nil || r.ID != id || r.failed {
		return false
	}
	if _, ok := r.pending[window]; !ok {
		return false
	}
	delete(r.pending, window)
	if !saved {
		r.failed = true
	}
	if r.failed || len(r.pending) == 0 {
		close(r.done)
	}
	return true
}

// Wait uses the existing 6-second budget. It leaves the attempt active until
// the caller settles teardown or sends cancellation, preventing other conclusions.
func (g *MemoCloseGate) Wait(review *MemoCloseReview) bool {
	return g.wait(review, gracefulQuitBudget)
}

// WaitFor 供宿主测试注入短预算；生产调用仍用 Wait 的既有 6 秒口径。
func (g *MemoCloseGate) WaitFor(review *MemoCloseReview, budget time.Duration) bool {
	return g.wait(review, budget)
}

func (g *MemoCloseGate) wait(r *MemoCloseReview, budget time.Duration) bool {
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-r.done:
		g.mu.Lock()
		defer g.mu.Unlock()
		return g.active == r && !r.failed && len(r.pending) == 0
	case <-timer.C:
		return false
	}
}

func (g *MemoCloseGate) End(review *MemoCloseReview, allowDiscard bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active != review {
		return
	}
	g.active = nil
	if review.discardTimer != nil {
		review.discardTimer.Stop()
	}
	// A timed-out/failed app exit never grants permission to discard multiple
	// windows. A secondary confirmation is bound to the affected window only.
	if allowDiscard && review.failed && review.target != "" {
		g.discardID, g.discardOwner, g.discardAppScope = review.ID, review.target, review.all
	}
}

// ClaimDiscard reserves only the explicitly confirmed single-window close.
// Scope is validated again at the native closing hook, not only at UI submission.
func (g *MemoCloseGate) ClaimDiscard(id, window string) (*MemoCloseReview, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active != nil || id == "" || window == "" || id != g.discardID || window != g.discardOwner {
		return nil, false
	}
	claim := &MemoCloseReview{ID: id, target: window, all: g.discardAppScope, discard: true}
	g.active = claim
	g.discardID, g.discardOwner = "", ""
	claim.discardTimer = time.AfterFunc(gracefulQuitBudget, func() { g.expireUnconsumedDiscard(claim) })
	return claim, true
}

func (g *MemoCloseGate) DiscardForClose(window string, exitsApp bool) (claimed, sameScope bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	r := g.active
	if r == nil || !r.discard || r.target != window {
		return false, false
	}
	return true, r.all == exitsApp
}

// UseDiscardInHook consumes the reservation at actual native close delivery.
// Wails Close can enqueue a hook after the RPC/goroutine has returned.
func (g *MemoCloseGate) UseDiscardInHook(window string, exitsApp bool) (*MemoCloseReview, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	r := g.active
	if r == nil || !r.discard || r.target != window || r.discardTaken {
		return nil, false
	}
	r.discardTaken = true
	r.discardTimer.Stop()
	return r, r.all == exitsApp
}

func (g *MemoCloseGate) expireUnconsumedDiscard(claim *MemoCloseReview) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active == claim && claim.discard && !claim.discardTaken {
		g.active = nil
	}
}

func (g *MemoCloseGate) Active() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active != nil
}

// AdmitWriter serializes registration only, not window construction. This
// prevents a new editor with no vote from being swept up after approval.
func (g *MemoCloseGate) AdmitWriter(register func()) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active != nil {
		return false
	}
	register()
	return true
}
