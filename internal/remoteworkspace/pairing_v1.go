package remoteworkspace

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"sync"
	"time"
)

var (
	// ErrSyntheticPairingDenied never distinguishes an unknown identity, missing
	// invite, bad proof, revoked device, or a disabled authority at an API edge.
	ErrSyntheticPairingDenied = errors.New("synthetic pairing denied")
	// ErrSyntheticPairingNotVisible is returned only with a live, correctly bound
	// lease; unknown and out-of-scope refs are intentionally indistinguishable.
	ErrSyntheticPairingNotVisible = errors.New("synthetic session not visible")
)

const (
	syntheticInviteTTL    = 120 * time.Second
	syntheticReadLeaseTTL = 60 * time.Second
	syntheticMaxInvites   = 4
	syntheticMaxDevices   = 8
	syntheticSimStory     = "s_demo_story"
	syntheticSimQuiet     = "s_demo_quiet"
)

// SyntheticPairingOptions opt in only to this process-local test authority.
// There is deliberately no arbitrary scope, database/secret source, start
// hook, address binding, or App configuration behind these options.
type SyntheticPairingOptions struct {
	Enabled bool
	HostID  string
	Entries []string
}

// SyntheticPairingV1 is an unregistered read-only authority for synthetic
// integration. The zero value or disabled options do not issue anything.
// Its in-process owner methods must not be exposed as network APIs.
type SyntheticPairingV1 struct {
	mu              sync.Mutex
	enabled, closed bool
	hostID          string
	entries         map[string]struct{}
	invites         map[[32]byte]pairingInvite
	proposals       map[string]pairingOwnerProposal
	devices         map[string]*pairingDevice
	now             func() time.Time
	after           func(time.Duration, func()) pairingTimer
}
type pairingTimer interface{ Stop() bool }
type pairingInvite struct {
	entry string
	until time.Time
}
type pairingOwnerProposal struct {
	entry, deviceID, code string
	key                   *ecdsa.PublicKey
	until                 time.Time
}
type pairingDevice struct {
	entry      string
	key        *ecdsa.PublicKey
	scope      uint8
	generation uint64
	revoked    bool
	proof      *pairingIssuedProof
	active     *SyntheticReadLease
}
type pairingIssuedProof struct {
	wire  SyntheticPairingChallenge
	until time.Time
}
type SyntheticPairingInvite struct {
	Value     string
	ExpiresAt string
}
type SyntheticPairingProposal struct {
	RequestID      string
	ComparisonCode string
	ExpiresAt      string
}
type SyntheticPairingChallenge struct {
	ChallengeID string
	PayloadB64  string
}

// SyntheticReadLease is an non-serializable in-memory read capability, not a bearer
// string. Its closing signal must cancel any caller goroutine waiting to write
// streamed data; each new emission still requires Check. Already delivered or
// committed bytes cannot be recalled by a revocation.
type SyntheticReadLease struct {
	owner           *SyntheticPairingV1
	deviceID, entry string
	scope           uint8
	generation      uint64
	until           time.Time
	done            chan struct{}
	timer           pairingTimer
}

func NewSyntheticPairingV1(options SyntheticPairingOptions) (*SyntheticPairingV1, error) {
	if !options.Enabled {
		return &SyntheticPairingV1{}, nil
	}
	if !validPairingIdentity(options.HostID) || len(options.Entries) == 0 || len(options.Entries) > 4 {
		return nil, ErrSyntheticPairingDenied
	}
	o := &SyntheticPairingV1{
		enabled: true, hostID: options.HostID, entries: make(map[string]struct{}, len(options.Entries)),
		invites: make(map[[32]byte]pairingInvite), proposals: make(map[string]pairingOwnerProposal),
		devices: make(map[string]*pairingDevice), now: time.Now,
		after: func(d time.Duration, f func()) pairingTimer { return time.AfterFunc(d, f) },
	}
	for _, entry := range options.Entries {
		if _, present := o.entries[entry]; present || !validPairingEntry(entry) {
			return nil, ErrSyntheticPairingDenied
		}
		o.entries[entry] = struct{}{}
	}
	return o, nil
}
func syntheticPairingNonce() (string, error) {
	var random [32]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", ErrSyntheticPairingDenied
	}
	return base64.RawURLEncoding.EncodeToString(random[:]), nil
}
func parseSyntheticPairingKey(spki []byte) (*ecdsa.PublicKey, error) {
	if len(spki) == 0 || len(spki) > 128 {
		return nil, ErrSyntheticPairingDenied
	}
	parsed, err := x509.ParsePKIXPublicKey(spki)
	if err != nil {
		return nil, ErrSyntheticPairingDenied
	}
	key, ok := parsed.(*ecdsa.PublicKey)
	if !ok || key == nil || key.Curve != elliptic.P256() {
		return nil, ErrSyntheticPairingDenied
	}
	return key, nil
}
func pairingDeadline(now time.Time, ttl time.Duration) time.Time {
	// Use whole seconds on the wire without dropping the process monotonic
	// clock from the stored expiration when time.Now supplies it.
	wall := now.Add(ttl).Truncate(time.Second)
	return now.Add(wall.Sub(now))
}
func pairingExpiry(t time.Time) string { return t.UTC().Format(time.RFC3339) }
func pairingRefMask(ref string) uint8 {
	switch ref {
	case syntheticSimStory:
		return 1
	case syntheticSimQuiet:
		return 2
	default:
		return 0
	}
}
func syntheticScope(refs []string) uint8 {
	var result uint8
	if len(refs) == 0 || len(refs) > 2 {
		return 0
	}
	for _, ref := range refs {
		n := pairingRefMask(ref)
		if n == 0 || n&result != 0 {
			return 0
		}
		result |= n
	}
	return result
}
func (p *SyntheticPairingV1) activeLocked() bool            { return p.enabled && !p.closed }
func (p *SyntheticPairingV1) entryExists(entry string) bool { _, ok := p.entries[entry]; return ok }
func (p *SyntheticPairingV1) prunePairingLocked(now time.Time) {
	for k, v := range p.invites {
		if !v.until.After(now) {
			delete(p.invites, k)
		}
	}
	for k, v := range p.proposals {
		if !v.until.After(now) {
			delete(p.proposals, k)
		}
	}
}

// OpenInvite and Approve are intentionally local-owner operations.
func (p *SyntheticPairingV1) OpenInvite(entry string) (SyntheticPairingInvite, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.activeLocked() || !p.entryExists(entry) {
		return SyntheticPairingInvite{}, ErrSyntheticPairingDenied
	}
	now := p.now()
	p.prunePairingLocked(now)
	if len(p.invites) >= syntheticMaxInvites {
		return SyntheticPairingInvite{}, ErrSyntheticPairingDenied
	}
	secret, err := syntheticPairingNonce()
	if err != nil {
		return SyntheticPairingInvite{}, err
	}
	hash := sha256.Sum256([]byte(secret))
	if _, ok := p.invites[hash]; ok {
		return SyntheticPairingInvite{}, ErrSyntheticPairingDenied
	}
	expires := pairingDeadline(now, syntheticInviteTTL)
	p.invites[hash] = pairingInvite{entry, expires}
	return SyntheticPairingInvite{secret, pairingExpiry(expires)}, nil
}

func (p *SyntheticPairingV1) Propose(entry, invite, deviceID string, spki []byte) (SyntheticPairingProposal, error) {
	if !validPairingNonce(invite) || !validPairingIdentity(deviceID) {
		return SyntheticPairingProposal{}, ErrSyntheticPairingDenied
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.activeLocked() || !p.entryExists(entry) {
		return SyntheticPairingProposal{}, ErrSyntheticPairingDenied
	}
	p.prunePairingLocked(p.now())
	hash := sha256.Sum256([]byte(invite))
	grant, ok := p.invites[hash]
	if !ok || grant.entry != entry || p.devices[deviceID] != nil || len(p.devices)+len(p.proposals) >= syntheticMaxDevices {
		return SyntheticPairingProposal{}, ErrSyntheticPairingDenied
	}
	for _, old := range p.proposals {
		if old.deviceID == deviceID {
			return SyntheticPairingProposal{}, ErrSyntheticPairingDenied
		}
	}
	pub, err := parseSyntheticPairingKey(spki)
	if err != nil {
		return SyntheticPairingProposal{}, err
	}
	request, err := syntheticPairingNonce()
	if err != nil {
		return SyntheticPairingProposal{}, err
	}
	if _, ok := p.proposals[request]; ok {
		return SyntheticPairingProposal{}, ErrSyntheticPairingDenied
	}
	check, err := rand.Int(rand.Reader, big.NewInt(100000000))
	if err != nil {
		return SyntheticPairingProposal{}, ErrSyntheticPairingDenied
	}
	code := fmt.Sprintf("%08d", check.Int64())
	delete(p.invites, hash)
	p.proposals[request] = pairingOwnerProposal{entry, deviceID, code, pub, grant.until}
	return SyntheticPairingProposal{request, code, pairingExpiry(grant.until)}, nil
}

func (p *SyntheticPairingV1) Approve(entry, requestID, comparisonCode string, refs []string) error {
	mask := syntheticScope(refs)
	if mask == 0 || !validPairingNonce(requestID) || len(comparisonCode) != 8 {
		return ErrSyntheticPairingDenied
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.activeLocked() {
		return ErrSyntheticPairingDenied
	}
	p.prunePairingLocked(p.now())
	q, ok := p.proposals[requestID]
	if !ok || q.entry != entry || p.devices[q.deviceID] != nil || subtle.ConstantTimeCompare([]byte(q.code), []byte(comparisonCode)) != 1 {
		return ErrSyntheticPairingDenied
	}
	if !q.until.After(p.now()) {
		delete(p.proposals, requestID)
		return ErrSyntheticPairingDenied
	}
	delete(p.proposals, requestID)
	p.devices[q.deviceID] = &pairingDevice{entry: entry, key: q.key, scope: mask, generation: 1}
	return nil
}

func (p *SyntheticPairingV1) Challenge(entry, deviceID string) (SyntheticPairingChallenge, error) {
	if !validPairingIdentity(deviceID) || len(entry) > 64 {
		return SyntheticPairingChallenge{}, ErrSyntheticPairingDenied
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	d := p.devices[deviceID]
	if !p.activeLocked() || d == nil || d.revoked || d.entry != entry {
		return SyntheticPairingChallenge{}, ErrSyntheticPairingDenied
	}
	now := p.now()
	// Duplicate issuance cannot invalidate a currently valid proof.
	if c := d.proof; c != nil && c.until.After(now) {
		return c.wire, nil
	}
	id, err := syntheticPairingNonce()
	if err != nil {
		return SyntheticPairingChallenge{}, err
	}
	expires := pairingDeadline(now, pairingProofTTL)
	q := PairingProofEnvelopeV1{Version: 1, Purpose: pairingProofPurposeV1, HostID: p.hostID, Entry: entry, DeviceID: deviceID, ChallengeID: id, ExpiresAt: pairingExpiry(expires)}
	body, err := json.Marshal(q)
	if err != nil {
		return SyntheticPairingChallenge{}, ErrSyntheticPairingDenied
	}
	wire := SyntheticPairingChallenge{id, base64.RawURLEncoding.EncodeToString(body)}
	d.proof = &pairingIssuedProof{wire, expires}
	return wire, nil
}

func (p *SyntheticPairingV1) Verify(entry, deviceID, challengeID, signatureB64 string) (*SyntheticReadLease, error) {
	sig, valid := canonicalRawURL(signatureB64, 72)
	if !valid || !validPairingNonce(challengeID) || !validPairingIdentity(deviceID) || len(entry) > 64 {
		return nil, ErrSyntheticPairingDenied
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	d := p.devices[deviceID]
	if !p.activeLocked() || d == nil || d.revoked || d.entry != entry || d.proof == nil || d.proof.wire.ChallengeID != challengeID {
		return nil, ErrSyntheticPairingDenied
	}
	now := p.now()
	proof := d.proof
	d.proof = nil // a matching attempt, successful or not, consumes the challenge.
	if !proof.until.After(now) {
		return nil, ErrSyntheticPairingDenied
	}
	expect := PairingProofBindingV1{HostID: p.hostID, Entry: entry, DeviceID: deviceID, ChallengeID: challengeID}
	bytes, err := ValidateSyntheticPairingProofV1(proof.wire.PayloadB64, expect, now)
	if err != nil {
		return nil, ErrSyntheticPairingDenied
	}
	h := sha256.Sum256(bytes)
	if !ecdsa.VerifyASN1(d.key, h[:], sig) {
		return nil, ErrSyntheticPairingDenied
	}
	leaseStart := p.now()
	if leaseStart.Before(now) || !proof.until.After(leaseStart) {
		return nil, ErrSyntheticPairingDenied
	}
	p.closeLeaseLocked(d)
	lease := &SyntheticReadLease{owner: p, entry: entry, deviceID: deviceID, scope: d.scope, generation: d.generation, until: leaseStart.Add(syntheticReadLeaseTTL), done: make(chan struct{})}
	d.active = lease
	lease.timer = p.after(syntheticReadLeaseTTL, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if dev := p.devices[deviceID]; dev != nil && dev.active == lease {
			p.closeLeaseLocked(dev)
		}
	})
	return lease, nil
}

func (p *SyntheticPairingV1) closeLeaseLocked(d *pairingDevice) {
	lease := d.active
	if lease == nil {
		return
	}
	d.active = nil
	if lease.timer != nil {
		lease.timer.Stop()
	}
	close(lease.done)
}
func (l *SyntheticReadLease) Done() <-chan struct{} {
	if l == nil || l.done == nil {
		done := make(chan struct{})
		close(done)
		return done
	}
	return l.done
}
func (l *SyntheticReadLease) Check(entry, ref string) error {
	if l == nil || l.owner == nil {
		return ErrSyntheticPairingDenied
	}
	p := l.owner
	p.mu.Lock()
	defer p.mu.Unlock()
	d := p.devices[l.deviceID]
	if !p.activeLocked() || d == nil || d.revoked || d.active != l || d.generation != l.generation || entry != l.entry {
		return ErrSyntheticPairingDenied
	}
	if !l.until.After(p.now()) {
		p.closeLeaseLocked(d)
		return ErrSyntheticPairingDenied
	}
	if mask := pairingRefMask(ref); mask == 0 || mask&l.scope == 0 {
		return ErrSyntheticPairingNotVisible
	}
	return nil
}
func (p *SyntheticPairingV1) Revoke(deviceID string) error {
	if !validPairingIdentity(deviceID) {
		return ErrSyntheticPairingDenied
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	d := p.devices[deviceID]
	if !p.activeLocked() || d == nil || d.revoked {
		return ErrSyntheticPairingDenied
	}
	d.generation++
	d.revoked = true
	d.scope = 0
	d.key = nil
	d.proof = nil
	p.closeLeaseLocked(d)
	return nil
}
func (p *SyntheticPairingV1) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	p.closed = true
	for _, d := range p.devices {
		p.closeLeaseLocked(d)
	}
	clear(p.invites)
	clear(p.proposals)
	clear(p.devices)
}
