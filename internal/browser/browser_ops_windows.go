//go:build windows

package browser

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/json"
	"fmt"
	"net/url"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"
)

// BrowserAction is deliberately NOT another Eval binding: only a fixed page
// program, a JSON value and a caller-owned control. No profile paths, handles,
// raw scripts, cross-frame traversal or URLs supplied as action targets.
//
//go:embed browser_actions.js
var browserActionJS string

// All fields except ticket state are STA-owned. A nested message pump can
// dispatch another job on that SAME thread while ExecuteScript is pending.
type browserOperations struct {
	instance                                    string
	epoch                                       uint64
	navID                                       uint64
	nav                                         *browserEventHandler
	busy                                        bool
	cursor, cuePending, capturing, disableBatch bool
	uncertain                                   string
	tickets                                     browserTickets
}

type browserTickets struct {
	mu     sync.Mutex
	active map[string]*browserTicket
	recent []string
}

type browserTicket struct {
	state atomic.Int32 // 0 queued, 1 handed to WebView, 2 cancelled before send
	until time.Time
}

func (t *browserTicket) issue(now time.Time) bool {
	return now.Before(t.until) && t.state.CompareAndSwap(0, 1)
}

func (t *browserTicket) cancel() string {
	t.state.CompareAndSwap(0, 2)
	if t.state.Load() == 1 {
		return "result_unknown"
	}
	return "not_sent"
}

func (q *browserTickets) begin(id string, deadline time.Time) *browserTicket {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(id) < 8 || len(id) > 96 || len(q.active) >= 8 || q.active[id] != nil {
		return nil
	}
	for _, old := range q.recent {
		if old == id {
			return nil
		}
	}
	t := &browserTicket{until: deadline}
	if q.active == nil {
		q.active = make(map[string]*browserTicket)
	}
	q.active[id] = t
	return t
}

func (q *browserTickets) remember(id string) {
	if len(q.recent) >= 256 {
		q.recent = q.recent[1:]
	}
	q.recent = append(q.recent, id)
}

func (q *browserTickets) finish(id string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	delete(q.active, id)
	q.remember(id)
}

func (q *browserTickets) cancel(id string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if t := q.active[id]; t != nil {
		t.cancel()
	} else if len(id) >= 8 && len(id) <= 96 {
		// A separate Wails call may overtake the queued operation.
		q.remember(id)
	}
}

func (o *browserOperations) version() string {
	if o.nav == nil {
		return ""
	}
	return fmt.Sprintf("%s.%d", o.instance, o.epoch)
}

func installBrowserOperations(inst *browserInstance) {
	o := &inst.ops
	o.instance = rand.Text()
	handler := newBrowserEventHandler(wvIIDNavigationStartingEventHandler, inst.logf, nil)
	handler.onArgs = func(args unsafe.Pointer) {
		o.epoch++
		o.navID, _ = wvSlotU64Out(args, wvNavStartingSlotGetNavigationID)
		inst.loading = true
		browserNotifyLoading(inst)
	}
	if err := wvAddHandler(unsafe.Pointer(inst.webview), wvSlotAddNavigationStarting, handler); err == nil {
		o.nav = handler
	} else {
		inst.logf("WARN", "浏览器页面代次不可用，已关闭批量操作")
	}
}

func (h *Host) actionOwner(ctx context.Context, id string) *browserInstance {
	// No last-active-window fallback for actions, even if focus changed.
	if h.deps.ParentForCall == nil {
		return nil
	}
	owner := h.deps.ParentForCall(ctx)
	inst := browserGet(id)
	if inst == nil || owner == 0 || inst.ownerHWND != owner {
		return nil
	}
	return inst
}

func (h *Host) BrowserCancelAction(ctx context.Context, id, opID string) error {
	if inst := h.actionOwner(ctx, id); inst != nil {
		inst.ops.tickets.cancel(opID)
	}
	return nil
}

type browserActionRequest struct {
	Session string
	URL     string
	Kind    string
	Params  map[string]any
}

func browserActionResult(status, reason string) map[string]any {
	return map[string]any{"status": status, "reason": reason}
}

func (h *Host) BrowserAction(ctx context.Context, id, epoch, opID, request string, timeoutMs int) (map[string]any, error) {
	reject := func(reason string) (map[string]any, error) { return browserActionResult("not_sent", reason), nil }
	var r browserActionRequest
	if len(request) > 32768 || epoch == "" || json.Unmarshal([]byte(request), &r) != nil || r.Session == "" || r.URL == "" || r.Params == nil {
		return reject("invalid_request")
	}
	inst := h.actionOwner(ctx, id)
	if inst == nil {
		return reject("wrong_owner")
	}
	inst.markUsed()
	switch r.Kind {
	case "snapshot", "probe", "cursor":
	case "check", "apply":
		u, err := url.Parse(r.URL)
		if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "https" && u.Scheme != "http") || inst.profileKey != "sess-"+r.Session {
			return reject("single_step_required")
		}
	default:
		return reject("invalid_operation")
	}
	budget := time.Duration(max(1, min(30000, timeoutMs))) * time.Millisecond
	deadline := time.Now().Add(budget)
	ticket := inst.ops.tickets.begin(opID, deadline)
	if ticket == nil {
		return reject("duplicate_or_queue_full")
	}
	defer inst.ops.tickets.finish(opID)
	status := browserActionResult("not_sent", "stale_target")
	err := browserHostRunWith(min(5*time.Second, budget), func() {
		ops := &inst.ops
		valid := func() bool {
			if ctx.Err() != nil || browserGet(id) != inst || inst.webview == nil || ops.version() != epoch || inst.loading || inst.picking {
				return false
			}
			current, e := inst.webview.GetSource()
			return e == nil && current == r.URL
		}
		if !valid() {
			return
		}
		if ops.busy || ops.uncertain == epoch {
			status = browserActionResult("not_sent", "page_busy_or_uncertain")
			return
		}
		ops.busy = true
		defer func() { ops.busy = false }()
		if ops.disableBatch && (r.Kind == "apply" || r.Kind == "check") {
			status = browserActionResult("not_sent", "batch_disabled")
			return
		}
		show := (r.Kind == "apply" || r.Kind == "cursor") && ops.cursor && !ops.capturing && inst.place == browserPlaceAttached && inst.visible && foregroundBrowserOwner(inst.ownerHWND)
		if show {
			ops.cuePending = true
		}
		data, _ := json.Marshal([]any{r.Kind, r.Params, r.URL, epoch, show})
		script := "(" + browserActionJS + ")(..." + string(data) + ")"
		if !valid() || !ticket.issue(time.Now()) {
			status = browserActionResult("not_sent", "expired_or_cancelled")
			return
		}
		handler, e := wvCallExecScriptStart(inst.webview, script)
		if e != nil {
			status = browserActionResult("not_sent", "dispatch_failed")
			return
		}
		raw, e := handler.waitPump(time.Until(deadline))
		var value map[string]any
		if e != nil || len(raw) > 256*1024 || json.Unmarshal([]byte(raw), &value) != nil || value == nil || !valid() {
			if r.Kind == "apply" {
				ops.uncertain = epoch
			}
			status = browserActionResult("result_unknown", "no_receipt_or_page_changed")
			return
		}
		status = map[string]any{"status": "done", "value": value}
	})
	if err != nil {
		// Never read closure output concurrently with a late STA job.
		return browserActionResult(ticket.cancel(), "dispatch_interrupted"), nil
	}
	return status, nil
}
