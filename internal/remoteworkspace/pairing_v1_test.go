package remoteworkspace

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	pairEntryA  = "https://127.0.0.1:47101"
	pairEntryB  = "https://127.0.0.1:47102"
	pairHost    = "host_demo_remote01"
	pairDeviceA = "device_demo_android01"
	pairDeviceB = "device_demo_android02"
)

func pairV1Options() SyntheticPairingOptions {
	return SyntheticPairingOptions{Enabled: true, HostID: pairHost, Entries: []string{pairEntryA, pairEntryB}}
}
func freshPairing(t *testing.T) *SyntheticPairingV1 {
	t.Helper()
	p, err := NewSyntheticPairingV1(pairV1Options())
	if err != nil {
		t.Fatal("could not initialize isolated pairing")
	}
	t.Cleanup(p.Close)
	return p
}
func makePairV1Key(t *testing.T) (*ecdsa.PrivateKey, []byte) {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(&k.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return k, der
}
func pairV1Sign(t *testing.T, k *ecdsa.PrivateKey, bytes []byte) string {
	t.Helper()
	h := sha256.Sum256(bytes)
	sig, err := ecdsa.SignASN1(rand.Reader, k, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(sig)
}
func rawChallengeV1(t *testing.T, c SyntheticPairingChallenge) []byte {
	t.Helper()
	r, ok := canonicalRawURL(c.PayloadB64, pairingProofPayloadLimit)
	if !ok {
		t.Fatal("generated proof payload was not canonical")
	}
	return r
}
func approvePairDevice(t *testing.T, p *SyntheticPairingV1, entry, id string, refs ...string) *ecdsa.PrivateKey {
	t.Helper()
	k, spki := makePairV1Key(t)
	i, err := p.OpenInvite(entry)
	if err != nil {
		t.Fatal(err)
	}
	proposal, err := p.Propose(entry, i.Value, id, spki)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Approve(entry, proposal.RequestID, proposal.ComparisonCode, refs); err != nil {
		t.Fatal(err)
	}
	return k
}
func mintPairLease(t *testing.T, p *SyntheticPairingV1, entry, id string, k *ecdsa.PrivateKey) *SyntheticReadLease {
	t.Helper()
	c, err := p.Challenge(entry, id)
	if err != nil {
		t.Fatal(err)
	}
	l, err := p.Verify(entry, id, c.ChallengeID, pairV1Sign(t, k, rawChallengeV1(t, c)))
	if err != nil || l == nil {
		t.Fatal("fixture proof was not verified")
	}
	return l
}
func channelClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func TestPairingV1DefaultClosedAndCanonicalOrigin(t *testing.T) {
	var zero SyntheticPairingV1
	p, err := NewSyntheticPairingV1(SyntheticPairingOptions{HostID: pairHost, Entries: []string{pairEntryA}})
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range []*SyntheticPairingV1{&zero, p} {
		if i, e := o.OpenInvite(pairEntryA); !errors.Is(e, ErrSyntheticPairingDenied) || i.Value != "" {
			t.Fatal("closed fixture opened an invite")
		}
		if c, e := o.Challenge(pairEntryA, pairDeviceA); !errors.Is(e, ErrSyntheticPairingDenied) || c.PayloadB64 != "" {
			t.Fatal("closed fixture issued a proof")
		}
		o.Close()
	}
	for _, s := range []string{"http://127.0.0.1:10", "https://localhost:10", "https://0.0.0.0:10", "https://192.0.2.1:10", "https://127.0.0.1:0", "https://127.0.0.1:0010", "https://127.0.0.2:10", "https://127.0.0.1:10/", "https://127.0.0.1:10?", "https://127.0.0.1:10#", "https://[::ffff:127.0.0.1]:10", "https://[::1%25test]:10"} {
		_, e := NewSyntheticPairingV1(SyntheticPairingOptions{Enabled: true, HostID: pairHost, Entries: []string{s}})
		if !errors.Is(e, ErrSyntheticPairingDenied) {
			t.Fatalf("nonfixture entry accepted: %q", s)
		}
	}
	a, e := NewSyntheticPairingV1(SyntheticPairingOptions{Enabled: true, HostID: pairHost, Entries: []string{"https://[::1]:40770"}})
	if e != nil {
		t.Fatal("canonical IPv6 loopback unexpectedly refused")
	}
	a.Close()
}

func TestPairingV1InvitationAloneDoesNotGrantAndCannotCrossEntry(t *testing.T) {
	p := freshPairing(t)
	k, spki := makePairV1Key(t)
	i, err := p.OpenInvite(pairEntryA)
	if err != nil {
		t.Fatal(err)
	}
	if _, e := p.Propose(pairEntryB, i.Value, pairDeviceA, spki); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("invite moved across entry")
	}
	if _, e := p.Propose(pairEntryA, i.Value, pairDeviceA, []byte("not SPKI")); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("arbitrary public key accepted")
	}
	q, e := p.Propose(pairEntryA, i.Value, pairDeviceA, spki)
	if e != nil {
		t.Fatal(e)
	}
	if _, e := p.Propose(pairEntryA, i.Value, pairDeviceB, spki); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("invite was reused")
	}
	if _, e := p.Challenge(pairEntryA, pairDeviceA); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("pending proposal was treated as approval")
	}
	for _, v := range []struct {
		entry, code string
		refs        []string
	}{
		{pairEntryB, q.ComparisonCode, []string{syntheticSimStory}},
		{pairEntryA, "xxxxxxxx", []string{syntheticSimStory}},
		{pairEntryA, q.ComparisonCode, []string{"any_real_session"}},
		{pairEntryA, q.ComparisonCode, []string{syntheticSimStory, syntheticSimStory}},
	} {
		if e := p.Approve(v.entry, q.RequestID, v.code, v.refs); !errors.Is(e, ErrSyntheticPairingDenied) {
			t.Fatal("invalid owner receipt or scope admitted")
		}
	}
	if e := p.Approve(pairEntryA, q.RequestID, q.ComparisonCode, []string{syntheticSimStory}); e != nil {
		t.Fatal(e)
	}
	if e := p.Approve(pairEntryA, q.RequestID, q.ComparisonCode, []string{syntheticSimQuiet}); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("owner receipt replay expanded scope")
	}
	l := mintPairLease(t, p, pairEntryA, pairDeviceA, k)
	if e := l.Check(pairEntryA, syntheticSimStory); e != nil {
		t.Fatal("approved synthetic ref missing")
	}
	for _, ref := range []string{syntheticSimQuiet, "unknown"} {
		if e := l.Check(pairEntryA, ref); !errors.Is(e, ErrSyntheticPairingNotVisible) {
			t.Fatal("scope leak or enumeration")
		}
	}
	if e := l.Check(pairEntryB, syntheticSimStory); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("read lease usable at wrong entry")
	}
}

func TestPairingV1ProofExactlyBoundAndConcurrentReplayDenied(t *testing.T) {
	p := freshPairing(t)
	k := approvePairDevice(t, p, pairEntryA, pairDeviceA, syntheticSimStory)
	other := approvePairDevice(t, p, pairEntryB, pairDeviceB, syntheticSimQuiet)
	c, err := p.Challenge(pairEntryA, pairDeviceA)
	if err != nil {
		t.Fatal(err)
	}
	same, err := p.Challenge(pairEntryA, pairDeviceA)
	if err != nil || same != c {
		t.Fatal("duplicate issuance invalidated the pending proof")
	}
	data := rawChallengeV1(t, c)
	bad, ok := readPairingEnvelope(data)
	if !ok {
		t.Fatal("invalid issued proof")
	}
	bad.HostID = "host_demo_different01"
	wrongHost, _ := json.Marshal(bad)
	if _, e := p.Verify(pairEntryB, pairDeviceA, c.ChallengeID, pairV1Sign(t, k, data)); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("old proof eligible on another entry")
	}
	if _, e := p.Verify(pairEntryA, pairDeviceB, c.ChallengeID, pairV1Sign(t, other, data)); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("old proof eligible for another device")
	}
	if _, e := p.Verify(pairEntryA, pairDeviceA, c.ChallengeID, pairV1Sign(t, k, wrongHost)); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("proof signed for other host accepted")
	}
	if _, e := p.Verify(pairEntryA, pairDeviceA, c.ChallengeID, pairV1Sign(t, k, data)); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("matching failed attempt did not consume proof")
	}
	c, err = p.Challenge(pairEntryA, pairDeviceA)
	if err != nil {
		t.Fatal(err)
	}
	sig := pairV1Sign(t, k, rawChallengeV1(t, c))
	var successes atomic.Int32
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			if _, e := p.Verify(pairEntryA, pairDeviceA, c.ChallengeID, sig); e == nil {
				successes.Add(1)
			}
		})
	}
	wg.Wait()
	if successes.Load() != 1 {
		t.Fatal("proof was not one-shot under concurrent verification")
	}
}

type fixturePairTimer struct {
	f       func()
	stopped bool
}

func (w *fixturePairTimer) Stop() bool { old := w.stopped; w.stopped = true; return !old }

func TestPairingV1BoundsExpiryAndScopedRevocation(t *testing.T) {
	p := freshPairing(t)
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	p.now = func() time.Time { return now }
	var timers []*fixturePairTimer
	p.after = func(_ time.Duration, f func()) pairingTimer {
		w := &fixturePairTimer{f: f}
		timers = append(timers, w)
		return w
	}
	for range syntheticMaxInvites {
		if _, e := p.OpenInvite(pairEntryA); e != nil {
			t.Fatal(e)
		}
	}
	if _, e := p.OpenInvite(pairEntryA); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("invite table unbounded")
	}
	now = now.Add(syntheticInviteTTL)
	a := approvePairDevice(t, p, pairEntryA, pairDeviceA, syntheticSimStory)
	b := approvePairDevice(t, p, pairEntryB, pairDeviceB, syntheticSimQuiet)
	c, e := p.Challenge(pairEntryA, pairDeviceA)
	if e != nil {
		t.Fatal(e)
	}
	now = now.Add(pairingProofTTL)
	if _, e := p.Verify(pairEntryA, pairDeviceA, c.ChallengeID, pairV1Sign(t, a, rawChallengeV1(t, c))); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("expired proof granted read scope")
	}
	old := mintPairLease(t, p, pairEntryA, pairDeviceA, a)
	l := mintPairLease(t, p, pairEntryA, pairDeviceA, a)
	sibling := mintPairLease(t, p, pairEntryB, pairDeviceB, b)
	if !channelClosed(old.Done()) || channelClosed(l.Done()) || !timers[0].stopped {
		t.Fatal("renewal did not replace old lease cleanly")
	}
	// Simulate a timer that had already started before Stop took effect.
	timers[0].f()
	if channelClosed(l.Done()) {
		t.Fatal("old timer closed a newer lease")
	}
	if e := p.Revoke(pairDeviceA); e != nil {
		t.Fatal(e)
	}
	if !channelClosed(l.Done()) || channelClosed(sibling.Done()) {
		t.Fatal("revocation was not isolated")
	}
	if _, e := p.Challenge(pairEntryA, pairDeviceA); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("revoked identity could authenticate")
	}
	now = now.Add(syntheticReadLeaseTTL)
	timers[2].f()
	if !channelClosed(sibling.Done()) || !errors.Is(sibling.Check(pairEntryB, syntheticSimQuiet), ErrSyntheticPairingDenied) {
		t.Fatal("lease timer did not cancel a waiting reader")
	}
	p.Close()
	if _, e := p.OpenInvite(pairEntryA); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("closed authority resumed issuing permits")
	}
}

func TestPairingV1SharedOfflineVectors(t *testing.T) {
	var file struct {
		Version  int
		Now      string
		Expected PairingProofBindingV1
		Cases    []struct {
			Name, PayloadB64, SPKIB64, SignatureB64 string
			Valid                                   bool
		}
	}
	raw, err := os.ReadFile("testdata/v1_pairing_vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &file); err != nil || file.Version != 1 || len(file.Cases) != 19 {
		t.Fatal("shared public Go/Android vector set changed")
	}
	now, err := time.Parse(time.RFC3339, file.Now)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range file.Cases {
		t.Run(row.Name, func(t *testing.T) {
			exact, e := ValidateSyntheticPairingProofV1(row.PayloadB64, file.Expected, now)
			der, dk := canonicalRawURL(row.SPKIB64, 128)
			sig, sk := canonicalRawURL(row.SignatureB64, 72)
			p, k := parseSyntheticPairingKey(der)
			h := sha256.Sum256(exact)
			ok := e == nil && dk && sk && k == nil && ecdsa.VerifyASN1(p, h[:], sig)
			if ok != row.Valid {
				t.Fatal("Go did not match agreed DER/semantic case")
			}
		})
	}
}

func TestPairingV1ProofCannotAgeOutDuringVerificationAndStillLease(t *testing.T) {
	p := freshPairing(t)
	start := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	p.now = func() time.Time { return start }
	k := approvePairDevice(t, p, pairEntryA, pairDeviceA, syntheticSimStory)
	c, err := p.Challenge(pairEntryA, pairDeviceA)
	if err != nil {
		t.Fatal(err)
	}
	proof := pairV1Sign(t, k, rawChallengeV1(t, c))
	var checks int
	p.now = func() time.Time {
		checks++
		if checks == 1 {
			return start.Add(pairingProofTTL - time.Millisecond)
		}
		return start.Add(pairingProofTTL)
	}
	if lease, e := p.Verify(pairEntryA, pairDeviceA, c.ChallengeID, proof); lease != nil || !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("proof that expired at the point of lease publication was admitted")
	}
	if _, e := p.Verify(pairEntryA, pairDeviceA, c.ChallengeID, proof); !errors.Is(e, ErrSyntheticPairingDenied) {
		t.Fatal("expired in-flight proof was not consumed")
	}
}

func TestPairingV1OwnerApprovalMustStillBeWithinTheWindow(t *testing.T) {
	p := freshPairing(t)
	start := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	p.now = func() time.Time { return start }
	_, spki := makePairV1Key(t)
	invite, err := p.OpenInvite(pairEntryA)
	if err != nil {
		t.Fatal(err)
	}
	proposal, err := p.Propose(pairEntryA, invite.Value, pairDeviceA, spki)
	if err != nil {
		t.Fatal(err)
	}
	var checks int
	p.now = func() time.Time {
		checks++
		if checks == 1 {
			return start.Add(syntheticInviteTTL - time.Millisecond)
		}
		return start.Add(syntheticInviteTTL)
	}
	if err := p.Approve(pairEntryA, proposal.RequestID, proposal.ComparisonCode, []string{syntheticSimStory}); !errors.Is(err, ErrSyntheticPairingDenied) {
		t.Fatal("approval was issued after its invitation window")
	}
	if _, err := p.Challenge(pairEntryA, pairDeviceA); !errors.Is(err, ErrSyntheticPairingDenied) {
		t.Fatal("expired pending proposal became an approved device")
	}
}
