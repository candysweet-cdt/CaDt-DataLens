package remoteworkspace

import (
	"sync"
	"time"
)

// ownerControl is an unregistered, process-local transaction coordinator.
// It issues no key, transports no bytes, and never treats an owner decision as a
// device lease. Only a future trusted local adapter can bind the window and
// acknowledge the effect. No renderer field may be used to create window tokens.
type ownerWindowToken struct{ private bool }

type ownerControlState string

const (
	ownerOff       ownerControlState = "off"
	ownerReady     ownerControlState = "ready"
	ownerWaiting   ownerControlState = "waiting"
	ownerPending   ownerControlState = "pending"
	ownerApproved  ownerControlState = "approved"
	ownerRevoked   ownerControlState = "revoked"
	ownerUncertain ownerControlState = "uncertain"
)
const ownerInviteMax = 120 * time.Second
const ownerEffectLimit = 15 * time.Second

type ownerView struct {
	State    ownerControlState
	Revision uint64
	Busy     bool
	Until    time.Time
}

// The owning invitation holds only this tiny identity and consumed bit, not
// any request, assertion, or credential bytes. It is never recycled.
type ownerAssertionReservation struct{ used bool } // guarded by the existing ownerControl.mu

type ownerOperation struct {
	action string
	// Unique pointer identity, no identifying device, route or secret exposed.
	private bool

	// Reservation for this invitation only, protected by its ownerControl.mu.
	ownerAssertion *ownerAssertionReservation
}
type ownerReadFence struct{ done chan struct{} }
type ownerOutcome uint8

const (
	ownerNotKnown  ownerOutcome = iota // ambiguous; default must never grant
	ownerConfirmed                     // after authoritative effect and receipt, not a UI callback
	ownerRejected                      // authoritative no-effect; not a timeout or partial write
)

type ownerControl struct {
	mu           sync.Mutex
	now          func() time.Time
	window       *ownerWindowToken
	view         ownerView
	pending      *ownerOperation
	pendingUntil time.Time
	invitation   *ownerOperation
	fence        *ownerReadFence
}

func setupOwnerControl(w *ownerWindowToken) *ownerControl {
	if w == nil {
		return &ownerControl{}
	}
	return &ownerControl{window: w, now: time.Now, view: ownerView{State: ownerOff, Revision: 1}}
}
func (c *ownerControl) owned(w *ownerWindowToken) bool { return w != nil && w == c.window }
func (c *ownerControl) stopReads() {
	if c.fence != nil {
		close(c.fence.done)
		c.fence = nil
	}
}
func (c *ownerControl) state(s ownerControlState, until time.Time) {
	c.view.Revision++
	c.view.State = s
	c.view.Until = until
	c.view.Busy = false
}
func (c *ownerControl) ambiguous() {
	c.stopReads()
	c.pending = nil
	c.pendingUntil = time.Time{}
	c.invitation = nil
	c.state(ownerUncertain, time.Time{})
}
func (c *ownerControl) expire(now time.Time) {
	if c.pending != nil {
		if !c.pendingUntil.After(now) || (!c.view.Until.IsZero() && !c.view.Until.After(now)) {
			c.ambiguous()
		}
		return
	}
	if c.view.Until.IsZero() || c.view.Until.After(now) {
		return
	}
	c.invitation = nil
	c.state(ownerReady, time.Time{})
}
func (c *ownerControl) snapshot(w *ownerWindowToken) (ownerView, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.owned(w) {
		return ownerView{}, false
	}
	c.expire(c.now())
	return c.view, true
}

// start holds no external lock and calls no authority, network, IO, or callback.
// Local enable changes presentation only. All other authorized changes require
// a current transaction ticket and an authoritative result from the adapter.
func (c *ownerControl) start(w *ownerWindowToken, rev uint64, action, code string) (ownerView, *ownerOperation, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.owned(w) {
		return ownerView{}, nil, "owner_denied"
	}
	now := c.now()
	c.expire(now)
	if c.view.Revision != rev {
		return c.view, nil, "state_changed"
	}
	if c.pending != nil {
		if action == "disable" && code == "" {
			c.ambiguous()
			return c.view, nil, "needs_reconciliation"
		}
		return c.view, nil, "busy"
	}
	if c.view.State == ownerUncertain {
		return c.view, nil, "needs_reconciliation"
	}
	if action != "approve" && code != "" {
		return c.view, nil, "invalid_action"
	}
	switch {
	case action == "enable" && c.view.State == ownerOff:
		c.state(ownerReady, time.Time{})
		return c.view, nil, ""
	case action == "begin" && (c.view.State == ownerReady || c.view.State == ownerRevoked):
	case action == "cancel" && (c.view.State == ownerWaiting || c.view.State == ownerPending):
		c.invitation = nil
	case action == "approve" && c.view.State == ownerPending:
		if len(code) != 8 {
			return c.view, nil, "code_mismatch"
		}
		for i := 0; i < len(code); i++ {
			if code[i] < '0' || code[i] > '9' {
				return c.view, nil, "code_mismatch"
			}
		}
	case action == "revoke" && c.view.State == ownerApproved:
		c.stopReads()
	case action == "disable" && c.view.State != ownerOff:
		c.stopReads()
	default:
		return c.view, nil, "invalid_action"
	}
	op := &ownerOperation{action: action, private: true}
	c.pending = op
	c.pendingUntil = now.Add(ownerEffectLimit)
	c.view.Busy = true
	c.view.Revision++
	// The caller must use code only for the exact matching authoritative effect;
	// the coordinator deliberately doesn't copy it into state, ticket or status.
	return c.view, op, ""
}

// settle is called only after the local adapter has completed the exact effect.
// It cannot revive a stale/closed owner, and a default outcome never grants a lease.
func (c *ownerControl) settle(w *ownerWindowToken, op *ownerOperation, result ownerOutcome, deadline time.Time) (ownerView, *ownerReadFence, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.owned(w) {
		return ownerView{}, nil, "owner_denied"
	}
	if op == nil || op != c.pending {
		return c.view, nil, "stale_receipt"
	}
	now := c.now()
	if !c.pendingUntil.After(now) || (!c.view.Until.IsZero() && !c.view.Until.After(now)) {
		c.ambiguous()
		return c.view, nil, "needs_reconciliation"
	}
	c.pending = nil
	c.pendingUntil = time.Time{}
	if (result != ownerConfirmed && result != ownerRejected) || (op.action != "begin" && !deadline.IsZero()) {
		c.ambiguous()
		return c.view, nil, "needs_reconciliation"
	}
	if result == ownerRejected {
		// Rejection after stopping old bytes cannot safely turn delivery back on.
		if op.action == "revoke" || op.action == "disable" || op.action == "cancel" || !deadline.IsZero() {
			c.ambiguous()
			return c.view, nil, "needs_reconciliation"
		}
		c.state(c.view.State, c.view.Until)
		return c.view, nil, "effect_rejected"
	}
	switch op.action {
	case "begin":
		if !deadline.After(now) || deadline.Sub(now) > ownerInviteMax {
			c.ambiguous()
			return c.view, nil, "needs_reconciliation"
		}
		c.invitation = op
		c.state(ownerWaiting, deadline)
	case "cancel":
		c.invitation = nil
		c.state(ownerReady, time.Time{})
	case "approve":
		c.invitation = nil
		c.fence = &ownerReadFence{done: make(chan struct{})}
		c.state(ownerApproved, time.Time{})
	case "revoke":
		c.invitation = nil
		c.state(ownerRevoked, time.Time{})
	case "disable":
		c.invitation = nil
		c.state(ownerOff, time.Time{})
	default:
		c.ambiguous()
		return c.view, nil, "needs_reconciliation"
	}
	return c.view, c.fence, ""
}

// propose receives an already validated peer proposal from the trusted adapter,
// tagged with the exact invitation. It does not take an ID from a device or UI.
func (c *ownerControl) propose(invitation *ownerOperation) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.window == nil {
		return false
	}
	c.expire(c.now())
	if invitation == nil || invitation != c.invitation || c.view.State != ownerWaiting || c.pending != nil {
		return false
	}
	c.state(ownerPending, c.view.Until)
	return true
}

// withdrawWindow is called by the trusted window lifecycle, never a UI string.
// Local delivery stays closed even when the last pending backend operation
// later reports success. The adapter still owns underlying persistent cleanup.
func (c *ownerControl) withdrawWindow(w *ownerWindowToken) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.owned(w) {
		return false
	}
	c.stopReads()
	c.pending = nil
	c.pendingUntil = time.Time{}
	c.invitation = nil
	c.window = nil
	c.state(ownerOff, time.Time{})
	return true
}

// allowedForDelivery is only this component's local cancellation fence. Real
// delivery must also check the independent, correctly scoped device read lease.
func (c *ownerControl) allowedForDelivery(f *ownerReadFence) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return f != nil && f == c.fence && c.window != nil && c.view.State == ownerApproved && !c.view.Busy
}
