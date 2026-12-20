package remoteworkspace

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const offlineOwnerRP = "owner-proof.invalid"

type ownerAssertionFixture struct {
	control *ownerControl
	slot    *ownerAssertionSlot
	w       *ownerWindowToken
	e       *ownerAssertionEnrollment
	i       ownerAssertionIntent
	at      time.Time
	key     *ecdsa.PrivateKey
}

func offlineOwnerKey(t *testing.T, curve elliptic.Curve) (*ecdsa.PrivateKey, []byte) {
	t.Helper()
	k, err := ecdsa.GenerateKey(curve, rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	b, err := x509.MarshalPKIXPublicKey(&k.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return k, b
}

func newOwnerAssertionFixture(t *testing.T) *ownerAssertionFixture {
	t.Helper()
	key, b := offlineOwnerKey(t, elliptic.P256())
	_, host := offlineOwnerKey(t, elliptic.P256())
	_, device := offlineOwnerKey(t, elliptic.P256())
	i := ownerAssertionIntent{HostID: "synthetic_owner_host", Entry: "https://127.0.0.1:13777", DeviceID: "synthetic_owner_device",
		SessionRef: "s_demo_story", OwnerID: "synthetic_local_owner", HostKeyHash: sha256.Sum256(host), DeviceKeyHash: sha256.Sum256(device),
		Scope: ownerAssertionReadOnly, WindowGeneration: 1, OwnerGeneration: 2, ProposalGeneration: 3, EnrollmentGeneration: 4}
	e := newOwnerAssertionEnrollment(offlineOwnerRP, "https://"+offlineOwnerRP, i.OwnerID,
		[]byte("offline_credential_001"), []byte("offline_user_handle_001"), b, i.EnrollmentGeneration, 0)
	if e == nil {
		t.Fatal("offline enrollment not accepted")
	}
	w := &ownerWindowToken{}
	f := &ownerAssertionFixture{w: w, control: setupOwnerControl(w), e: e, i: i, at: time.Unix(1750000000, 0), key: key}
	f.control.now = func() time.Time { return f.at }
	f.slot = newOwnerAssertionSlot(f.control, w)
	ownerPendingAt(t, f.control, w, f.at)
	return f
}
func (f *ownerAssertionFixture) begin(t *testing.T) *ownerAssertionRequest {
	t.Helper()
	v, ok := f.control.snapshot(f.w)
	if !ok {
		t.Fatal("fixture owner unavailable")
	}
	r := f.control.beginOwnerAssertion(f.w, v.Revision, f.slot, f.i, f.e)
	if r == nil {
		t.Fatal("valid proof request denied")
	}
	return r
}
func signOwnerAssertion(t *testing.T, f *ownerAssertionFixture, raw, rp string, flags byte, count uint32) *ownerAssertionResponse {
	t.Helper()
	auth := make([]byte, 37)
	h := sha256.Sum256([]byte(rp))
	copy(auth, h[:])
	auth[32] = flags
	binary.BigEndian.PutUint32(auth[33:], count)
	h = sha256.Sum256([]byte(raw))
	msg := append(bytes.Clone(auth), h[:]...)
	h = sha256.Sum256(msg)
	signature, err := ecdsa.SignASN1(rand.Reader, f.key, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return &ownerAssertionResponse{[]byte(f.e.credentialID), []byte(f.e.expectedUserHandle), []byte(raw), auth, signature}
}
func (f *ownerAssertionFixture) evidence(r *ownerAssertionRequest, p *ownerAssertionResponse) *ownerAssertionEvidence {
	return f.control.verifyOwnerAssertion(f.w, r, f.i, f.e, p)
}

func TestOwnerAssertionValidDoesNotAuthorizeAndSingleUse(t *testing.T) {
	f := newOwnerAssertionFixture(t)
	r := f.begin(t)
	if r.until != f.at.Add(ownerAssertionMaxWait) {
		t.Fatal("fixture did not cap deadline")
	}
	s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 1)
	if ev := f.evidence(r, s); ev == nil || ev.request != r || ev.signCount != 1 {
		t.Fatal("valid offline proof rejected")
	}
	if ev := f.evidence(r, s); ev != nil {
		t.Fatal("assertion reused")
	}
	v, _ := f.control.snapshot(f.w)
	if v.State != ownerPending || v.Busy || f.control.allowedForDelivery(nil) || f.control.fence != nil {
		t.Fatal("assertion evidence altered existing authority")
	}
	v, _ = f.control.snapshot(f.w)
	if f.control.beginOwnerAssertion(f.w, v.Revision, f.slot, f.i, f.e) != nil {
		t.Fatal("same authoritative invitation produced a second challenge")
	}
	old := ownerStart(t, f.control, f.w, "cancel", "")
	if _, _, why := f.control.settle(f.w, old, ownerConfirmed, time.Time{}); why != "" {
		t.Fatal("cancel after assertion")
	}
	begin := ownerStart(t, f.control, f.w, "begin", "")
	if _, _, why := f.control.settle(f.w, begin, ownerConfirmed, f.at.Add(time.Minute)); why != "" || !f.control.propose(begin) {
		t.Fatal("begin new invitation")
	}
	next := f.begin(t)
	if r.rawClientData == next.rawClientData || f.evidence(next, s) != nil {
		t.Fatal("stale response accepted by a fresh challenge")
	}
	if f.evidence(next, signOwnerAssertion(t, f, next.rawClientData, f.e.rpID, 0x05, 2)) != nil {
		t.Fatal("failed challenge was retried")
	}
}

func TestOwnerAssertionRejectsDefaultAndWrongOwnerBeforeState(t *testing.T) {
	var zero ownerControl
	f := newOwnerAssertionFixture(t)
	if zero.beginOwnerAssertion(f.w, 0, f.slot, f.i, f.e) != nil || (*ownerControl)(nil).beginOwnerAssertion(f.w, 0, f.slot, f.i, f.e) != nil ||
		f.control.beginOwnerAssertion(nil, 0, f.slot, f.i, f.e) != nil || setupOwnerControl(f.w).beginOwnerAssertion(f.w, 1, f.slot, f.i, f.e) != nil {
		t.Fatal("default evidence unexpectedly available")
	}
	v, _ := f.control.snapshot(f.w)
	bad := f.i
	bad.Scope = 0
	if f.control.beginOwnerAssertion(f.w, v.Revision, nil, f.i, f.e) != nil ||
		f.control.beginOwnerAssertion(f.w, v.Revision, f.slot, bad, f.e) != nil ||
		f.control.beginOwnerAssertion(f.w, v.Revision-1, f.slot, f.i, f.e) != nil ||
		f.control.beginOwnerAssertion(f.w, v.Revision, f.slot, f.i, nil) != nil ||
		f.control.beginOwnerAssertion(&ownerWindowToken{}, v.Revision, f.slot, f.i, f.e) != nil {
		t.Fatal("default or stale owner opened a request")
	}
	r := f.begin(t)
	signed := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
	if f.control.verifyOwnerAssertion(&ownerWindowToken{}, r, f.i, f.e, signed) != nil ||
		zero.verifyOwnerAssertion(f.w, r, f.i, f.e, signed) != nil || f.evidence(r, signed) == nil {
		t.Fatal("foreign caller opened or consumed exact owner's assertion")
	}
}

func TestOwnerAssertionWrongSignedScopeOrContext(t *testing.T) {
	tests := map[string]func(*ownerAssertionIntent){
		"host":       func(i *ownerAssertionIntent) { i.HostID = "another_offline_host" },
		"host-key":   func(i *ownerAssertionIntent) { i.HostKeyHash[2] ^= 2 },
		"device":     func(i *ownerAssertionIntent) { i.DeviceID = "another_offline_device" },
		"device-key": func(i *ownerAssertionIntent) { i.DeviceKeyHash[2] ^= 2 },
		"entry":      func(i *ownerAssertionIntent) { i.Entry = "https://127.0.0.1:13778" },
		"owner":      func(i *ownerAssertionIntent) { i.OwnerID = "another_offline_owner" },
		"scope":      func(i *ownerAssertionIntent) { i.Scope = 255 },
		"session":    func(i *ownerAssertionIntent) { i.SessionRef = "s_demo_quiet" },
		"window":     func(i *ownerAssertionIntent) { i.WindowGeneration++ },
		"context":    func(i *ownerAssertionIntent) { i.OwnerGeneration++ },
		"proposal":   func(i *ownerAssertionIntent) { i.ProposalGeneration++ },
		"enrollment": func(i *ownerAssertionIntent) { i.EnrollmentGeneration++ },
	}
	for n, mutate := range tests {
		t.Run(n, func(t *testing.T) {
			f := newOwnerAssertionFixture(t)
			r := f.begin(t)
			changed := f.i
			mutate(&changed)
			s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
			if f.control.verifyOwnerAssertion(f.w, r, changed, f.e, s) != nil || f.evidence(r, s) != nil {
				t.Fatal("changed binding accepted or unexpectedly retried")
			}
		})
	}
	t.Run("missing-enrollment-consumes", func(t *testing.T) {
		f := newOwnerAssertionFixture(t)
		r := f.begin(t)
		s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
		if f.control.verifyOwnerAssertion(f.w, r, f.i, nil, s) != nil || f.evidence(r, s) != nil {
			t.Fatal("missing enrollment could recover the same timed request")
		}
	})
	t.Run("enrollment-replaced-even-with-same-public-fields", func(t *testing.T) {
		f := newOwnerAssertionFixture(t)
		r := f.begin(t)
		s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
		other := *f.e
		if f.control.verifyOwnerAssertion(f.w, r, f.i, &other, s) != nil || f.evidence(r, s) != nil {
			t.Fatal("stale enrollment allowed")
		}
	})
}

func TestOwnerAssertionRejectsInvalidNativeBytes(t *testing.T) {
	cases := map[string]func(*testing.T, *ownerAssertionFixture, *ownerAssertionRequest) *ownerAssertionResponse{
		"absent-result": func(*testing.T, *ownerAssertionFixture, *ownerAssertionRequest) *ownerAssertionResponse { return nil },
		"success-without-proof": func(*testing.T, *ownerAssertionFixture, *ownerAssertionRequest) *ownerAssertionResponse {
			return &ownerAssertionResponse{}
		},
		"wrong-rp": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, r.rawClientData, "other.invalid", 0x05, 0)
		},
		"wrong-origin": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, string(bytes.ReplaceAll([]byte(r.rawClientData), []byte(offlineOwnerRP), []byte("other.invalid"))), f.e.rpID, 0x05, 0)
		},
		"cross-origin": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, string(bytes.ReplaceAll([]byte(r.rawClientData), []byte("false"), []byte("true"))), f.e.rpID, 0x05, 0)
		},
		"original-changed": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, " "+r.rawClientData, f.e.rpID, 0x05, 0)
		},
		"no-UP": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x04, 0)
		},
		"no-UV": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x01, 0)
		},
		"extension": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x85, 0)
		},
		"backup": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x0d, 0)
		},
		"id": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
			s.credentialID[0] ^= 1
			return s
		},
		"handle": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
			s.userHandle[0] ^= 1
			return s
		},
		"key": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			a := newOwnerAssertionFixture(t)
			return signOwnerAssertion(t, a, r.rawClientData, f.e.rpID, 0x05, 0)
		},
		"DER-trailing": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
			s.derSignature = append(s.derSignature, 0)
			return s
		},
		"bounded-authdata": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
			s.authData = append(s.authData, 0)
			return s
		},
		"counter-drops": func(t *testing.T, f *ownerAssertionFixture, r *ownerAssertionRequest) *ownerAssertionResponse {
			return signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
		},
	}
	for n, produce := range cases {
		t.Run(n, func(t *testing.T) {
			f := newOwnerAssertionFixture(t)
			if n == "counter-drops" {
				f.e.lastNonzeroCount = 20
			}
			r := f.begin(t)
			if f.evidence(r, produce(t, f, r)) != nil {
				t.Fatal("wrong assertion accepted")
			}
			if f.evidence(r, signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 21)) != nil {
				t.Fatal("negative result was not spent")
			}
		})
	}
}

func TestOwnerAssertionUsesExistingExpiryAndOwnerState(t *testing.T) {
	for _, n := range []string{"cancel", "approval-in-progress", "close", "expiry", "during-verify"} {
		t.Run(n, func(t *testing.T) {
			f := newOwnerAssertionFixture(t)
			r := f.begin(t)
			payload := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
			switch n {
			case "cancel":
				cancel := ownerStart(t, f.control, f.w, "cancel", "")
				if v, _, why := f.control.settle(f.w, cancel, ownerConfirmed, time.Time{}); v.State != ownerReady || why != "" {
					t.Fatal("existing cancel failed")
				}
			case "approval-in-progress":
				ownerStart(t, f.control, f.w, "approve", "12345678")
			case "close":
				if !f.control.withdrawWindow(f.w) {
					t.Fatal("existing close failed")
				}
			case "expiry":
				f.at = r.until
			case "during-verify":
				count := 0
				f.control.now = func() time.Time {
					count++
					if count == 1 {
						return r.until.Add(-time.Nanosecond)
					}
					return r.until
				}
			}
			if f.evidence(r, payload) != nil {
				t.Fatal("closed/stale/expired operation accepted")
			}
		})
	}
}

func TestOwnerAssertionConcurrentNativeCallbacks(t *testing.T) {
	f := newOwnerAssertionFixture(t)
	r := f.begin(t)
	s := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 1)
	var g sync.WaitGroup
	var successes atomic.Int32
	for range 32 {
		g.Go(func() {
			if f.evidence(r, s) != nil {
				successes.Add(1)
			}
		})
	}
	g.Wait()
	if successes.Load() != 1 {
		t.Fatal("assertion exposed duplicate or zero receipts")
	}
}

func TestOwnerAssertionNoImplicitRPOrUnsupportedKeys(t *testing.T) {
	_, spki := offlineOwnerKey(t, elliptic.P256())
	_, badSPKI := offlineOwnerKey(t, elliptic.P384())
	for _, rp := range []string{"", "local", "127.0.0.1", "OWNER.INVALID", "owner.invalid.", "owner.invalid:443", "xn--2n.invalid/path", "https://owner.invalid", "-owner.invalid", "owner-.invalid", "owner.invalid ", "owner..invalid"} {
		if newOwnerAssertionEnrollment(rp, "https://"+rp, "synthetic_owner_001", []byte("offline_credential_001"), []byte("offline_user_handle_001"), spki, 1, 0) != nil {
			t.Fatal("noncanonical RP accepted")
		}
	}
	if newOwnerAssertionEnrollment(offlineOwnerRP, "https://"+offlineOwnerRP, "synthetic_owner_001", []byte("offline_credential_001"), []byte("offline_user_handle_001"), badSPKI, 1, 0) != nil ||
		newOwnerAssertionEnrollment(offlineOwnerRP, "http://"+offlineOwnerRP, "synthetic_owner_001", []byte("offline_credential_001"), []byte("offline_user_handle_001"), spki, 1, 0) != nil ||
		newOwnerAssertionEnrollment(offlineOwnerRP, "https://"+offlineOwnerRP, "synthetic_owner_001", []byte("offline_credential_001"), []byte("offline_user_handle_001"), spki, 0, 0) != nil {
		t.Fatal("wrong enrollment accepted")
	}
}

func TestOwnerAssertionConcurrentBeginUsesOneExistingInvitation(t *testing.T) {
	f := newOwnerAssertionFixture(t)
	v, _ := f.control.snapshot(f.w)
	var g sync.WaitGroup
	var count atomic.Int32
	for range 32 {
		g.Go(func() {
			if f.control.beginOwnerAssertion(f.w, v.Revision, f.slot, f.i, f.e) != nil {
				count.Add(1)
			}
		})
	}
	g.Wait()
	if count.Load() != 1 {
		t.Fatal("owner invitation got multiple or no platform requests")
	}
}

// Independent adapter handles are intentionally constructed for the same
// window, both before and during the competing begins.
func TestOwnerAssertionAcrossIndependentSlotsReservesInvitationOnce(t *testing.T) {
	f := newOwnerAssertionFixture(t)
	v, _ := f.control.snapshot(f.w)
	a := newOwnerAssertionSlot(f.control, f.w)
	b := newOwnerAssertionSlot(f.control, f.w)
	if a == nil || b == nil || a == b {
		t.Fatal("distinct handles were not built")
	}
	var g sync.WaitGroup
	got := make(chan *ownerAssertionRequest, 48)
	for n := range 48 {
		g.Go(func() {
			h := a
			if n%3 == 1 {
				h = b
			}
			if n%3 == 2 {
				h = newOwnerAssertionSlot(f.control, f.w)
			}
			if r := f.control.beginOwnerAssertion(f.w, v.Revision, h, f.i, f.e); r != nil {
				got <- r
			}
		})
	}
	g.Wait()
	close(got)
	if len(got) != 1 {
		t.Fatal("one invitation must issue exactly one challenge across independent handles")
	}
	winner := <-got
	if winner == nil || winner.invitation != f.control.invitation || winner.reservation != f.control.invitation.ownerAssertion {
		t.Fatal("exclusive request was not attached to the authoritative invitation")
	}
	fresh := newOwnerAssertionSlot(f.control, f.w)
	if f.control.beginOwnerAssertion(f.w, v.Revision, fresh, f.i, f.e) != nil {
		t.Fatal("later constructor reissued a challenge")
	}
	if f.evidence(winner, signOwnerAssertion(t, f, winner.rawClientData, f.e.rpID, 0x05, 1)) == nil {
		t.Fatal("winning handle cannot verify")
	}
	if f.control.beginOwnerAssertion(f.w, v.Revision, b, f.i, f.e) != nil ||
		f.control.beginOwnerAssertion(f.w, v.Revision, newOwnerAssertionSlot(f.control, f.w), f.i, f.e) != nil {
		t.Fatal("validated invitation was recycled")
	}
}

func TestOwnerAssertionNegativeResultCannotRegainInviteByReplacingSlot(t *testing.T) {
	f := newOwnerAssertionFixture(t)
	r := f.begin(t)
	v, _ := f.control.snapshot(f.w)
	if f.evidence(r, nil) != nil {
		t.Fatal("negative platform result approved")
	}
	other := newOwnerAssertionSlot(f.control, f.w)
	if f.control.beginOwnerAssertion(f.w, v.Revision, other, f.i, f.e) != nil ||
		f.evidence(r, signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)) != nil {
		t.Fatal("negative operation could silently retry on the same invitation")
	}
}

func TestOwnerAssertionCancellationNewInvitationAndWindowRejectOldResult(t *testing.T) {
	for _, n := range []string{"cancel-and-reinvite", "close-and-recreate"} {
		t.Run(n, func(t *testing.T) {
			f := newOwnerAssertionFixture(t)
			r := f.begin(t)
			p := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
			c, w := f.control, f.w
			switch n {
			case "cancel-and-reinvite":
				op := ownerStart(t, c, w, "cancel", "")
				if v, _, why := c.settle(w, op, ownerConfirmed, time.Time{}); why != "" || v.State != ownerReady {
					t.Fatal("old cancellation failed")
				}
				v, _ := c.snapshot(w)
				if c.beginOwnerAssertion(w, v.Revision, newOwnerAssertionSlot(c, w), f.i, f.e) != nil {
					t.Fatal("challenge while no invitation")
				}
				op = ownerStart(t, c, w, "begin", "")
				if _, _, why := c.settle(w, op, ownerConfirmed, f.at.Add(time.Minute)); why != "" || !c.propose(op) {
					t.Fatal("new invitation failed")
				}
			case "close-and-recreate":
				if !c.withdrawWindow(w) || newOwnerAssertionSlot(c, w) != nil {
					t.Fatal("closed owner could bind a fresh slot")
				}
				f.w = &ownerWindowToken{}
				f.control = setupOwnerControl(f.w)
				f.control.now = func() time.Time { return f.at }
				ownerPendingAt(t, f.control, f.w, f.at)
				f.i.WindowGeneration++
				f.i.OwnerGeneration++
			}
			f.i.ProposalGeneration++
			f.slot = newOwnerAssertionSlot(f.control, f.w)
			s := f.begin(t)
			if s.invitation == r.invitation || s.reservation == r.reservation || s.rawClientData == r.rawClientData {
				t.Fatal("new owner authority retained abandoned invitation identity")
			}
			if c.verifyOwnerAssertion(w, r, r.intent, f.e, p) != nil || f.evidence(r, p) != nil {
				t.Fatal("late valid proof revived abandoned owner")
			}
			if f.evidence(s, signOwnerAssertion(t, f, s.rawClientData, f.e.rpID, 0x05, 0)) == nil {
				t.Fatal("independent new invitation still blocked by old reservation")
			}
		})
	}
}

func TestOwnerAssertionDoesNotReplaceOriginalRevokeFence(t *testing.T) {
	f := newOwnerAssertionFixture(t)
	r := f.begin(t)
	p := signOwnerAssertion(t, f, r.rawClientData, f.e.rpID, 0x05, 0)
	if f.evidence(r, p) == nil || f.control.fence != nil {
		t.Fatal("assertion itself changed the old read fence")
	}
	// Solely an isolated synthetic authoritative-effect fixture. No production
	// integration is added or granted by the assertion result.
	op := ownerStart(t, f.control, f.w, "approve", "12345678")
	_, fence, why := f.control.settle(f.w, op, ownerConfirmed, time.Time{})
	if why != "" || !f.control.allowedForDelivery(fence) {
		t.Fatal("existing positive fence failed")
	}
	rev := ownerStart(t, f.control, f.w, "revoke", "")
	select {
	case <-fence.done:
	default:
		t.Fatal("original read fence stayed open during revocation")
	}
	if f.control.allowedForDelivery(fence) || f.evidence(r, p) != nil {
		t.Fatal("old fence or assertion became useful after revoke")
	}
	_, _, why = f.control.settle(f.w, rev, ownerRejected, time.Time{})
	if why != "needs_reconciliation" || f.control.allowedForDelivery(fence) {
		t.Fatal("negative revoke outcome reopened original delivery")
	}
}
