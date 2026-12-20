package remoteworkspace

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"strings"
	"time"
)

// Unregistered owner-verifier primitives. The device proof and its lease,
// trusted native source/enrollment, and ownerControl's effect are independent.
// There is no Windows ABI, renderer, doer, listener, external caller or store.
const ownerAssertionPurposeV1 = "cadt.remoteworkspace.owner.webauthn.read.v1"
const ownerAssertionMaxWait = 25 * time.Second

type ownerAssertionScope uint8

const ownerAssertionReadOnly ownerAssertionScope = 1

// This value MUST be built from the trusted adapter's authoritative owner
// session and proposal, not a remote document, UI fields, or returned payload.
type ownerAssertionIntent struct {
	HostID, Entry, DeviceID, SessionRef, OwnerID                                string
	HostKeyHash, DeviceKeyHash                                                  [32]byte
	Scope                                                                       ownerAssertionScope
	WindowGeneration, OwnerGeneration, ProposalGeneration, EnrollmentGeneration uint64
}

// Only a future trusted enrollment/store provides this record. A syntactically
// valid RPID is not proof of ownership of that RP or the Windows/account owner.
type ownerAssertionEnrollment struct {
	rpID, origin, ownerID, credentialID, expectedUserHandle string
	publicKey                                               *ecdsa.PublicKey
	generation                                              uint64
	lastNonzeroCount                                        uint32
}

// A trusted adapter can bind the current owner to an input handle. This
// handle grants no permission; even independently bound handles cannot
// create a second request for the same invitation.
type ownerAssertionSlot struct {
	control *ownerControl
	window  *ownerWindowToken
}

func newOwnerAssertionSlot(c *ownerControl, w *ownerWindowToken) *ownerAssertionSlot {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.owned(w) {
		return nil
	}
	return &ownerAssertionSlot{control: c, window: w}
}

type ownerAssertionRequest struct {
	reservation   *ownerAssertionReservation
	control       *ownerControl
	window        *ownerWindowToken
	invitation    *ownerOperation
	revision      uint64
	intent        ownerAssertionIntent
	enrollment    *ownerAssertionEnrollment
	until         time.Time
	rawClientData string // exact immutable bytes supplied to native call
}

// Copy bounded native bytes before release. A missing platform result is nil;
// never synthesize success from native status, a boolean, or a UI decision.
type ownerAssertionResponse struct {
	credentialID, userHandle, rawClientData, authData, derSignature []byte
}

// One result has precisely one frozen operation. Its only prospective consumer
// is an existing owner transaction that rechecks authority/state atomically.
// No method here turns evidence into ownerConfirmed, a device lease or I/O.
type ownerAssertionEvidence struct {
	request   *ownerAssertionRequest
	signCount uint32
}

func ownerAssertionCanonicalRP(rp string) bool {
	// Deliberately narrow DNS hostname and HTTPS default port only. The
	// privileged enrollment must separately verify app control of this site.
	if len(rp) < 4 || len(rp) > 253 || !strings.Contains(rp, ".") {
		return false
	}
	parts := strings.Split(rp, ".")
	last := parts[len(parts)-1]
	if len(last) < 2 || last[0] < 'a' || last[0] > 'z' {
		return false
	}
	for _, s := range parts {
		if len(s) == 0 || len(s) > 63 || s[0] == '-' || s[len(s)-1] == '-' {
			return false
		}
		for _, r := range s {
			if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') {
				return false
			}
		}
	}
	return true
}

func newOwnerAssertionEnrollment(rp, origin, ownerID string, id, handle, spki []byte, generation uint64, count uint32) *ownerAssertionEnrollment {
	if !ownerAssertionCanonicalRP(rp) || origin != "https://"+rp || !validPairingIdentity(ownerID) ||
		len(id) < 16 || len(id) > 256 || len(handle) < 16 || len(handle) > 64 || len(spki) == 0 || len(spki) > 256 || generation == 0 {
		return nil
	}
	key, err := x509.ParsePKIXPublicKey(spki)
	if err != nil {
		return nil
	}
	ownerKey, ok := key.(*ecdsa.PublicKey)
	if !ok || ownerKey.Curve != elliptic.P256() {
		return nil
	}
	return &ownerAssertionEnrollment{rp, origin, ownerID, string(id), string(handle), ownerKey, generation, count}
}

func validOwnerAssertionIntent(i ownerAssertionIntent, e *ownerAssertionEnrollment) bool {
	return e != nil && e.publicKey != nil && e.generation > 0 && i.EnrollmentGeneration == e.generation && i.OwnerID == e.ownerID &&
		validPairingIdentity(i.HostID) && validPairingEntry(i.Entry) && validPairingIdentity(i.DeviceID) &&
		(i.SessionRef == "s_demo_story" || i.SessionRef == "s_demo_quiet") &&
		i.HostKeyHash != [32]byte{} && i.DeviceKeyHash != [32]byte{} && i.HostKeyHash != i.DeviceKeyHash &&
		i.Scope == ownerAssertionReadOnly && i.WindowGeneration > 0 && i.OwnerGeneration > 0 && i.ProposalGeneration > 0
}

// Only existing ownerControl owns invitation, cancellation, approval, and revoke.
func (c *ownerControl) beginOwnerAssertion(w *ownerWindowToken, revision uint64, slot *ownerAssertionSlot, i ownerAssertionIntent, e *ownerAssertionEnrollment) *ownerAssertionRequest {
	if c == nil || slot == nil || slot.control != c || slot.window != w {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.owned(w) || c.now == nil || !validOwnerAssertionIntent(i, e) || revision != c.view.Revision ||
		c.view.State != ownerPending || c.pending != nil || c.invitation == nil {
		return nil
	}
	if c.invitation.ownerAssertion != nil {
		return nil
	}
	now := c.now()
	until := now.Add(ownerAssertionMaxWait)
	if c.view.Until.Before(until) {
		until = c.view.Until
	}
	if !now.Before(until) {
		return nil
	}
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil
	}
	body, err := json.Marshal(struct {
		Purpose           string
		Nonce             [32]byte
		Intent            ownerAssertionIntent
		RPID              string
		Origin            string
		OwnerCredentialID string
		Revision          uint64
		ExpiresAt         string
	}{ownerAssertionPurposeV1, nonce, i, e.rpID, e.origin, base64.RawURLEncoding.EncodeToString([]byte(e.credentialID)), revision, until.UTC().Format(time.RFC3339Nano)})
	if err != nil {
		return nil
	}
	digest := sha256.Sum256(body)
	raw, err := json.Marshal(struct {
		Type        string `json:"type"`
		Challenge   string `json:"challenge"`
		Origin      string `json:"origin"`
		CrossOrigin bool   `json:"crossOrigin"`
	}{"webauthn.get", base64.RawURLEncoding.EncodeToString(digest[:]), e.origin, false})
	if err != nil || !c.now().Before(until) {
		return nil
	}
	claim := &ownerAssertionReservation{}
	r := &ownerAssertionRequest{reservation: claim, control: c, window: w, invitation: c.invitation, revision: revision, intent: i, enrollment: e, until: until, rawClientData: string(raw)}
	c.invitation.ownerAssertion = claim
	return r
}

// Called under c.mu. Real native adapter must also ensure the same separately
// trusted current window, authoritative context and only its own prompt.
func (c *ownerControl) matchesOwnerAssertion(r *ownerAssertionRequest, i ownerAssertionIntent) bool {
	now := c.now()
	return r.reservation != nil && c.invitation != nil && c.invitation == r.invitation && c.invitation.ownerAssertion == r.reservation && c.owned(r.window) &&
		c.view.Revision == r.revision && c.view.State == ownerPending && c.pending == nil &&
		now.Before(r.until) && now.Before(c.view.Until) && r.intent == i
}

func (c *ownerControl) verifyOwnerAssertion(w *ownerWindowToken, r *ownerAssertionRequest, current ownerAssertionIntent, enrollment *ownerAssertionEnrollment, p *ownerAssertionResponse) *ownerAssertionEvidence {
	if c == nil || r == nil || r.control != c || r.window != w || r.reservation == nil || r.invitation == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.owned(w) || c.now == nil || r.invitation.ownerAssertion != r.reservation || r.reservation.used {
		return nil
	}
	r.reservation.used = true // a matching owner's denied/unknown final callback also consumes
	if enrollment == nil || r.enrollment != enrollment || !c.matchesOwnerAssertion(r, current) {
		return nil
	}
	count, ok := validateOwnerAssertionBytes(r, p)
	if !ok || !c.matchesOwnerAssertion(r, current) {
		return nil
	}
	return &ownerAssertionEvidence{request: r, signCount: count}
}

func validateOwnerAssertionBytes(r *ownerAssertionRequest, p *ownerAssertionResponse) (uint32, bool) {
	k := r.enrollment
	if p == nil || len(p.credentialID) != len(k.credentialID) || !bytes.Equal(p.credentialID, []byte(k.credentialID)) ||
		len(p.rawClientData) != len(r.rawClientData) || !bytes.Equal(p.rawClientData, []byte(r.rawClientData)) ||
		(len(p.userHandle) != 0 && (len(p.userHandle) != len(k.expectedUserHandle) || !bytes.Equal(p.userHandle, []byte(k.expectedUserHandle)))) ||
		len(p.authData) != 37 || len(p.derSignature) < 8 || len(p.derSignature) > 72 {
		return 0, false
	}
	rpHash := sha256.Sum256([]byte(k.rpID))
	// Strict profile: presence and verification, no AT/ED, backup or extra bits.
	if !bytes.Equal(rpHash[:], p.authData[:32]) || p.authData[32] != 0x05 {
		return 0, false
	}
	count := binary.BigEndian.Uint32(p.authData[33:37])
	if k.lastNonzeroCount > 0 && count <= k.lastNonzeroCount {
		return 0, false
	}
	clientHash := sha256.Sum256(p.rawClientData)
	var msg [69]byte
	copy(msg[:37], p.authData)
	copy(msg[37:], clientHash[:])
	hash := sha256.Sum256(msg[:])
	return count, ecdsa.VerifyASN1(k.publicKey, hash[:], p.derSignature)
}
