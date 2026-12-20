package remoteworkspace

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"sync"
	"testing"
	"time"
)

func ownerStart(t *testing.T, c *ownerControl, w *ownerWindowToken, verb, code string) *ownerOperation {
	t.Helper()
	s, ok := c.snapshot(w)
	if !ok {
		t.Fatal("owner absent")
	}
	_, op, why := c.start(w, s.Revision, verb, code)
	if why != "" {
		t.Fatalf("start %s: %s", verb, why)
	}
	return op
}
func ownerPendingAt(t *testing.T, c *ownerControl, w *ownerWindowToken, at time.Time) *ownerOperation {
	t.Helper()
	if ownerStart(t, c, w, "enable", "") != nil {
		t.Fatal("enable has inaccessible side effect")
	}
	begin := ownerStart(t, c, w, "begin", "")
	state, _, err := c.settle(w, begin, ownerConfirmed, at.Add(time.Minute))
	if err != "" || state.State != ownerWaiting || !c.propose(begin) || c.propose(begin) {
		t.Fatal("failed exact invitation")
	}
	return begin
}
func TestOwnerControlZeroCrossWindowAndLateCancellation(t *testing.T) {
	var zero ownerControl
	w, other := &ownerWindowToken{}, &ownerWindowToken{}
	if _, ok := zero.snapshot(w); ok {
		t.Fatal("zero is enabled")
	}
	if _, _, why := zero.start(w, 0, "enable", ""); why != "owner_denied" {
		t.Fatal("default mutation allowed")
	}
	if _, _, why := zero.settle(w, nil, ownerConfirmed, time.Time{}); why != "owner_denied" {
		t.Fatal("default seal allowed")
	}
	c := setupOwnerControl(w)
	at := time.Now()
	c.now = func() time.Time { return at }
	inv := ownerPendingAt(t, c, w, at)
	cur, _ := c.snapshot(w)
	if _, ok := c.snapshot(other); ok {
		t.Fatal("foreign status")
	}
	if _, _, why := c.start(other, cur.Revision, "approve", "10005000"); why != "owner_denied" {
		t.Fatal("foreign owner")
	}
	if _, _, why := c.start(w, cur.Revision-1, "approve", "10005000"); why != "state_changed" {
		t.Fatal("stale UI")
	}
	if _, _, why := c.start(w, cur.Revision, "approve", "０００１００００"); why != "code_mismatch" {
		t.Fatal("non-ASCII code")
	}
	op := ownerStart(t, c, w, "approve", "10005000")
	cur, _ = c.snapshot(w)
	if !cur.Busy {
		t.Fatal("missing busy projection")
	}
	if _, _, why := c.start(w, cur.Revision, "cancel", ""); why != "busy" {
		t.Fatal("parallel mutation accepted")
	}
	if c.propose(inv) {
		t.Fatal("pending replay")
	}
	if _, _, why := c.settle(other, op, ownerConfirmed, time.Time{}); why != "owner_denied" {
		t.Fatal("foreign receipt accepted")
	}
	if _, _, why := c.settle(w, inv, ownerConfirmed, time.Time{}); why != "stale_receipt" {
		t.Fatal("wrong transaction receipt accepted")
	}
	if c.withdrawWindow(other) || !c.withdrawWindow(w) || c.withdrawWindow(w) {
		t.Fatal("window replacement invalidation")
	}
	if _, f, why := c.settle(w, op, ownerConfirmed, time.Time{}); why != "owner_denied" || f != nil {
		t.Fatal("late approval revived window")
	}
}
func TestOwnerControlAttemptExpiryAndUnknownEffect(t *testing.T) {
	test := func(t *testing.T, mode string) {
		w := &ownerWindowToken{}
		c := setupOwnerControl(w)
		at := time.Date(2026, 12, 20, 13, 0, 0, 0, time.UTC)
		c.now = func() time.Time { return at }
		ownerPendingAt(t, c, w, at)
		op := ownerStart(t, c, w, "approve", "10005000")
		switch mode {
		case "late":
			at = at.Add(time.Minute)
			if _, f, why := c.settle(w, op, ownerConfirmed, time.Time{}); why != "needs_reconciliation" || f != nil {
				t.Fatal("late approval")
			}
		case "timeout":
			at = at.Add(ownerEffectLimit)
			if s, _ := c.snapshot(w); s.State != ownerUncertain || s.Busy {
				t.Fatal("stuck effect remains busy")
			}
			if _, f, why := c.settle(w, op, ownerConfirmed, time.Time{}); why != "stale_receipt" || f != nil {
				t.Fatal("deadline success became approval")
			}
		case "ambiguous":
			if _, f, why := c.settle(w, op, ownerNotKnown, time.Time{}); why != "needs_reconciliation" || f != nil {
				t.Fatal("unknown approval")
			}
		case "interrupted":
			s, _ := c.snapshot(w)
			if s.State != ownerPending || !s.Busy {
				t.Fatal("wrong busy state")
			}
			if s, _, why := c.start(w, s.Revision, "disable", ""); why != "needs_reconciliation" || s.State != ownerUncertain {
				t.Fatal("disable during pending did not fail closed")
			}
			if _, f, why := c.settle(w, op, ownerConfirmed, time.Time{}); why != "stale_receipt" || f != nil {
				t.Fatal("late success re-opened disable")
			}
		}
		cur, _ := c.snapshot(w)
		if cur.State != ownerUncertain {
			t.Fatal("silent claimed success")
		}
		if _, _, why := c.start(w, cur.Revision, "begin", ""); why != "needs_reconciliation" {
			t.Fatal("unsafe restart")
		}
	}
	for _, m := range []string{"late", "timeout", "ambiguous", "interrupted"} {
		t.Run(m, func(t *testing.T) { test(t, m) })
	}
}
func TestOwnerControlNativeCoreScopeAndRevokeFence(t *testing.T) {
	const entry = "https://127.0.0.1:1"
	const device = "test-device-static-001"
	p, e := NewSyntheticPairingV1(SyntheticPairingOptions{Enabled: true, HostID: "test-owner-control-01", Entries: []string{entry}})
	if e != nil {
		t.Fatal(e)
	}
	defer p.Close()
	w := &ownerWindowToken{}
	c := setupOwnerControl(w)
	ownerStart(t, c, w, "enable", "")
	open := ownerStart(t, c, w, "begin", "")
	inv, e := p.OpenInvite(entry)
	if e != nil {
		t.Fatal(e)
	}
	until, e := time.Parse(time.RFC3339, inv.ExpiresAt)
	if e != nil {
		t.Fatal(e)
	}
	if s, _, why := c.settle(w, open, ownerConfirmed, until); why != "" || s.State != ownerWaiting {
		t.Fatal("invalid authoritative receipt")
	}
	priv, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	der, e := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if e != nil {
		t.Fatal(e)
	}
	proposal, e := p.Propose(entry, inv.Value, device, der)
	if e != nil || !c.propose(open) {
		t.Fatal("peer proposal")
	}
	if _, e := p.Challenge(entry, device); e == nil {
		t.Fatal("challenge before approval")
	}
	wrong := "00000000"
	if proposal.ComparisonCode == wrong {
		wrong = "99999999"
	}
	reject := ownerStart(t, c, w, "approve", wrong)
	if err := p.Approve(entry, proposal.RequestID, wrong, []string{syntheticSimStory}); err == nil {
		t.Fatal("proof mismatch")
	}
	if s, f, why := c.settle(w, reject, ownerRejected, time.Time{}); s.State != ownerPending || f != nil || why != "effect_rejected" {
		t.Fatal("wrong code looked granted")
	}
	op := ownerStart(t, c, w, "approve", proposal.ComparisonCode)
	if e := p.Approve(entry, proposal.RequestID, proposal.ComparisonCode, []string{syntheticSimStory}); e != nil {
		t.Fatal(e)
	}
	s, f, why := c.settle(w, op, ownerConfirmed, time.Time{})
	if s.State != ownerApproved || f == nil || why != "" {
		t.Fatal("did not lock adapter AND gate")
	}
	ch, e := p.Challenge(entry, device)
	if e != nil {
		t.Fatal(e)
	}
	msg, e := base64.RawURLEncoding.DecodeString(ch.PayloadB64)
	if e != nil {
		t.Fatal(e)
	}
	digest := sha256.Sum256(msg)
	sig, e := ecdsa.SignASN1(rand.Reader, priv, digest[:])
	if e != nil {
		t.Fatal(e)
	}
	deviceLease, e := p.Verify(entry, device, ch.ChallengeID, base64.RawURLEncoding.EncodeToString(sig))
	if e != nil || !c.allowedForDelivery(f) || deviceLease.Check(entry, syntheticSimStory) != nil || deviceLease.Check(entry, syntheticSimQuiet) == nil {
		t.Fatal("scope or owner pair mismatch")
	}
	rd := ownerStart(t, c, w, "revoke", "")
	select {
	case <-f.done:
	default:
		t.Fatal("local gate did not stop on request")
	}
	if deviceLease.Check(entry, syntheticSimStory) != nil || c.allowedForDelivery(f) {
		t.Fatal("owner gate not independent of backend delay")
	}
	if err := p.Revoke(device); err != nil {
		t.Fatal(err)
	}
	if s, _, why := c.settle(w, rd, ownerConfirmed, time.Time{}); s.State != ownerRevoked || why != "" {
		t.Fatal("revoked receipt not projected")
	}
	select {
	case <-deviceLease.Done():
	default:
		t.Fatal("scope lease still alive")
	}
	if _, _, why := c.settle(w, op, ownerConfirmed, time.Time{}); why != "stale_receipt" {
		t.Fatal("old commit resurrected lease")
	}
}
func TestOwnerControlCloseRacesWithApprovalReceipt(t *testing.T) {
	for range 40 {
		w := &ownerWindowToken{}
		c := setupOwnerControl(w)
		at := time.Now()
		c.now = func() time.Time { return at }
		ownerPendingAt(t, c, w, at)
		op := ownerStart(t, c, w, "approve", "12340000")
		var fence *ownerReadFence
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); _, fence, _ = c.settle(w, op, ownerConfirmed, time.Time{}) }()
		go func() { defer wg.Done(); c.withdrawWindow(w) }()
		wg.Wait()
		if c.allowedForDelivery(fence) {
			t.Fatal("closed owner still allows")
		}
		if fence != nil {
			select {
			case <-fence.done:
			default:
				t.Fatal("active grant missed window close")
			}
		}
	}
}

// A local stop must stay in force even when durable/backend revocation doesn't
// return a successful receipt. "Uncertain" is not equivalent to "revoked".
func TestOwnerControlNegativeRevokeReceiptKeepsFenceClosed(t *testing.T) {
	for _, tc := range []struct {
		name    string
		outcome ownerOutcome
	}{
		{"authoritative_no_effect", ownerRejected},
		{"unknown_or_partial_effect", ownerNotKnown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := &ownerWindowToken{}
			c := setupOwnerControl(w)
			at := time.Now()
			c.now = func() time.Time { return at }
			ownerPendingAt(t, c, w, at)
			approve := ownerStart(t, c, w, "approve", "11223344")
			_, f, why := c.settle(w, approve, ownerConfirmed, time.Time{})
			if why != "" || f == nil || !c.allowedForDelivery(f) {
				t.Fatal("positive control did not open delivery")
			}
			revoke := ownerStart(t, c, w, "revoke", "")
			select {
			case <-f.done:
			default:
				t.Fatal("revoke request did not immediately close delivery")
			}
			status, returned, why := c.settle(w, revoke, tc.outcome, time.Time{})
			if why != "needs_reconciliation" || status.State != ownerUncertain || status.Busy || returned != nil {
				t.Fatal("negative receipt was treated as success or still in flight")
			}
			select {
			case <-f.done:
			default:
				t.Fatal("negative receipt reopened the old fence")
			}
			if c.allowedForDelivery(f) {
				t.Fatal("old fence now allows delivery")
			}
			if _, retry, why := c.start(w, status.Revision, "begin", ""); why != "needs_reconciliation" || retry != nil {
				t.Fatal("unreconciled owner started a new grant")
			}
			if _, next, why := c.settle(w, revoke, ownerConfirmed, time.Time{}); why != "stale_receipt" || next != nil {
				t.Fatal("a delayed replacement receipt rewrote the final local outcome")
			}
		})
	}
}
