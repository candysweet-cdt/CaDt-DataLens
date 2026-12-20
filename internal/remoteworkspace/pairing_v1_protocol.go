package remoteworkspace

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const pairingProofPurposeV1 = "cadt.remote-workspace.read-proof"
const pairingProofTTL = 30 * time.Second
const pairingProofPayloadLimit = 1024

// PairingProofEnvelopeV1 is the exact signed content of the offline v1
// proof contract. It is not an HTTP endpoint or a credential; no real
// DataLens session authority is derived from this type.
type PairingProofEnvelopeV1 struct {
	Version     int    `json:"version"`
	Purpose     string `json:"purpose"`
	HostID      string `json:"hostId"`
	Entry       string `json:"entry"`
	DeviceID    string `json:"deviceId"`
	ChallengeID string `json:"challengeId"`
	ExpiresAt   string `json:"expiresAt"`
}

// PairingProofBindingV1 is established independently by the caller. A client
// must not choose the expected host or entry from untrusted signed content.
type PairingProofBindingV1 struct {
	HostID      string `json:"hostId"`
	Entry       string `json:"entry"`
	DeviceID    string `json:"deviceId"`
	ChallengeID string `json:"challengeId"`
}

func validPairingIdentity(s string) bool {
	return len(s) >= 16 && len(s) <= 64 && strings.IndexFunc(s, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-')
	}) < 0
}

func validPairingEntry(s string) bool {
	if len(s) == 0 || len(s) > 64 {
		return false
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Opaque != "" || u.Path != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return false
	}
	a, err := netip.ParseAddr(u.Hostname())
	if err != nil || (a != netip.AddrFrom4([4]byte{127, 0, 0, 1}) && a != netip.IPv6Loopback()) || a.Zone() != "" || a.Is4In6() {
		return false
	}
	p, err := strconv.ParseUint(u.Port(), 10, 16)
	return err == nil && p != 0 && ("https://"+net.JoinHostPort(a.String(), strconv.FormatUint(p, 10))) == s
}

func canonicalRawURL(s string, max int) ([]byte, bool) {
	if len(s) == 0 || len(s) > base64.RawURLEncoding.EncodedLen(max) {
		return nil, false
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	return b, err == nil && len(b) > 0 && len(b) <= max && base64.RawURLEncoding.EncodeToString(b) == s
}

func validPairingNonce(s string) bool {
	if len(s) != 43 {
		return false
	}
	b, ok := canonicalRawURL(s, 32)
	return ok && len(b) == 32
}

func readPairingEnvelope(raw []byte) (PairingProofEnvelopeV1, bool) {
	var p PairingProofEnvelopeV1
	if len(raw) == 0 || len(raw) > pairingProofPayloadLimit || !utf8.Valid(raw) {
		return p, false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	op, err := dec.Token()
	if err != nil || op != json.Delim('{') {
		return p, false
	}
	seen := map[string]bool{}
	for dec.More() {
		k, err := dec.Token()
		name, ok := k.(string)
		if err != nil || !ok || seen[name] || len(seen) >= 7 {
			return p, false
		}
		seen[name] = true
		var dst any
		switch name {
		case "version":
			dst = &p.Version
		case "purpose":
			dst = &p.Purpose
		case "hostId":
			dst = &p.HostID
		case "entry":
			dst = &p.Entry
		case "deviceId":
			dst = &p.DeviceID
		case "challengeId":
			dst = &p.ChallengeID
		case "expiresAt":
			dst = &p.ExpiresAt
		default:
			return p, false
		}
		if err := dec.Decode(dst); err != nil {
			return p, false
		}
	}
	end, err := dec.Token()
	if err != nil || end != json.Delim('}') || len(seen) != 7 {
		return p, false
	}
	if _, err = dec.Token(); err != io.EOF {
		return p, false
	}
	return p, true
}

// ValidateSyntheticPairingProofV1 returns the exact bytes to sign only when
// they match an independently established binding and are still short lived.
// Callers must sign these bytes, not reconstructed JSON. This validator accepts
// object key order and whitespace, but rejects unknown, missing and duplicate
// keys. Android/desktop consumers may not accept a forged authority string
// just because the input includes a valid public certificate somewhere else.
func ValidateSyntheticPairingProofV1(payloadB64 string, expected PairingProofBindingV1, now time.Time) ([]byte, error) {
	if !validPairingIdentity(expected.HostID) || !validPairingIdentity(expected.DeviceID) ||
		!validPairingEntry(expected.Entry) || !validPairingNonce(expected.ChallengeID) || now.IsZero() {
		return nil, ErrSyntheticPairingDenied
	}
	raw, ok := canonicalRawURL(payloadB64, pairingProofPayloadLimit)
	if !ok {
		return nil, ErrSyntheticPairingDenied
	}
	p, ok := readPairingEnvelope(raw)
	if !ok || p.Version != 1 || p.Purpose != pairingProofPurposeV1 ||
		p.HostID != expected.HostID || p.Entry != expected.Entry || p.DeviceID != expected.DeviceID || p.ChallengeID != expected.ChallengeID {
		return nil, ErrSyntheticPairingDenied
	}
	end, err := time.Parse(time.RFC3339, p.ExpiresAt)
	if err != nil || end.UTC().Format(time.RFC3339) != p.ExpiresAt || !end.After(now) || end.Sub(now) > pairingProofTTL {
		return nil, ErrSyntheticPairingDenied
	}
	return raw, nil
}
