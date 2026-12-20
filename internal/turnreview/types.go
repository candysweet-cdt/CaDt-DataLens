// Package turnreview stores receipts from trusted in-process file writers. It
// never reads a workspace file, runs git, or implements write-back / undo.
package turnreview

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	maxFile     = 256 << 10
	maxTurn     = 4 << 20
	maxSession  = 64 << 20
	maxStore    = 256 << 20
	maxRecords  = 1024
	maxIndex    = 4 << 20
	maxSessions = 4096
	maxEntries  = 8192
)

var (
	ErrInvalid = errors.New("invalid turn-review input")
	ErrCorrupt = errors.New("invalid private review store")
	ErrFull    = errors.New("turn-review index limit reached")
)

type Record struct {
	Evidence      string `json:"evidence,omitempty"`
	OpID          string `json:"opId"`
	RelPath       string `json:"relPath"`
	Kind          string `json:"kind"`
	Before        string `json:"before"`
	After         string `json:"after"`
	BeforeExists  bool   `json:"beforeExists"`
	AfterExists   bool   `json:"afterExists"`
	BeforeVersion string `json:"beforeVersion,omitempty"`
	AfterVersion  string `json:"afterVersion,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

type Review struct {
	History    bool     `json:"history"`
	Pinned     bool     `json:"pinned"`
	Status     string   `json:"status"`
	Turn       string   `json:"turn"`
	Generation int64    `json:"generation"`
	SealedAt   int64    `json:"sealedAt"`
	Records    []Record `json:"records,omitempty"`
}

type Policy struct {
	History  bool `json:"history"`
	MaxTurns int  `json:"maxTurns"`
	Days     int  `json:"days"`
	// Partial means the caller observed some operations without certified evidence.
	Partial bool `json:"partial"`
}

func (p Policy) limits() (int, int) {
	n, d := 1, p.Days
	if p.History {
		n = p.MaxTurns
		if n <= 0 {
			n = 100
		}
		if n > 500 {
			n = 500
		}
		if d <= 0 {
			d = 30
		}
	} else if d <= 0 {
		d = 7
	}
	if d > 365 {
		d = 365
	}
	return n, d
}

type Store struct {
	issuer                    string
	root                      string
	now                       func() time.Time
	sessionLimit, globalLimit int64
}

// New takes a dedicated, private, application-controlled local data directory,
// never a workspace or an arbitrary path from a tool call.
func New(root string) *Store {
	return &Store{issuer: key(rand.Text()), root: root, now: time.Now, sessionLimit: maxSession, globalLimit: maxStore - 3*maxIndex}
}

func id(s string) bool {
	if len(s) == 0 || len(s) > 160 || s == "." || s == ".." {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("._:-", c)) {
			return false
		}
	}
	return true
}
func key(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:])
}
func digest(b []byte) string { sum := sha256.Sum256(b); return hex.EncodeToString(sum[:]) }
func hashOK(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'f' || c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

func relOK(p string) bool {
	if len(p) == 0 || len(p) > 1024 || !utf8.ValidString(p) || path.Clean(p) != p || p == "." || p == ".." || strings.HasPrefix(p, "../") || strings.HasPrefix(p, "/") || strings.ContainsAny(p, "\\:") {
		return false
	}
	for _, c := range p {
		if c < 32 || c == 127 {
			return false
		}
	}
	for _, c := range strings.Split(p, "/") {
		if strings.HasSuffix(c, " ") || strings.HasSuffix(c, ".") {
			return false
		}
	}
	return true
}
func privatePath(p string) bool {
	for _, s := range strings.Split(strings.ToLower(p), "/") {
		if s == ".git" || s == ".ssh" || s == ".aws" || s == ".gnupg" || s == ".azure" || s == ".kube" || s == ".env" || strings.HasPrefix(s, ".env.") || s == ".npmrc" || s == ".pypirc" || s == ".netrc" || s == "credentials" || strings.HasPrefix(s, "credentials.") || s == "auth.json" || strings.HasPrefix(s, "id_rsa") || strings.HasPrefix(s, "id_ed25519") || strings.HasSuffix(s, ".pem") || strings.HasSuffix(s, ".key") || strings.HasSuffix(s, ".p12") || strings.HasSuffix(s, ".pfx") || strings.HasSuffix(s, ".kdbx") || strings.HasSuffix(s, ".token") {
			return true
		}
	}
	return false
}
func unsafeText(s string) bool {
	return !utf8.ValidString(s) || strings.ContainsRune(s, 0) || strings.Contains(s, "PRIVATE KEY-----")
}

func narrowReason(reason string) string {
	switch reason {
	case "sensitive", "binary", "oversize", "uncertain", "unsupported", "untracked", "conflict", "quota", "incomplete", "metadata":
		return reason
	}
	return "untracked"
}

// Prepare accepts only already confirmed writes. Interrupted chains, unsafe
// paths and non-text must not promote a turn. Whole-turn equality is based on
// actual text and existence, never on a display patch or normalized lines.
func prepare(in []Record, partial bool) ([]Record, string, error) {
	if len(in) > maxRecords {
		return nil, "quota", nil
	}
	out := make([]Record, 0, len(in))
	seen := make(map[string]Record)
	spelling := map[string]string{}
	first, last := map[string]Record{}, map[string]Record{}
	broken := map[string]bool{}
	sum := 0
	for _, r := range in {
		if !id(r.OpID) || !relOK(r.RelPath) || !id(r.Kind) || len(r.BeforeVersion) > 256 || len(r.AfterVersion) > 256 {
			return nil, "", ErrInvalid
		}
		if previous, ok := seen[r.OpID]; ok {
			if previous != r {
				return nil, "", ErrInvalid
			}
			continue
		}
		seen[r.OpID] = r
		folded := strings.ToLower(r.RelPath)
		if previous, ok := spelling[folded]; ok && previous != r.RelPath {
			partial = true
			broken[previous] = true
			broken[r.RelPath] = true
		} else {
			spelling[folded] = r.RelPath
		}
		reason := r.Reason
		switch r.Evidence {
		case "created":
			if r.Kind != "create" || r.BeforeExists || !r.AfterExists || r.Before != "" || r.AfterVersion == "" {
				reason = "uncertain"
			}
		case "observed":
			partial = true
		default:
			r.Evidence = ""
			reason = "untracked"
		}
		switch {
		case privatePath(r.RelPath):
			reason = "sensitive"
		case reason != "":
			reason = narrowReason(reason)
		case len(r.Before) > maxFile || len(r.After) > maxFile:
			reason = "oversize"
		case unsafeText(r.Before) || unsafeText(r.After):
			reason = "binary"
		case (!r.BeforeExists && r.Before != "") || (!r.AfterExists && r.After != ""):
			reason = "uncertain"
		}
		if reason != "" {
			r.Before = ""
			r.After = ""
			r.BeforeVersion = ""
			r.AfterVersion = ""
			r.Reason = reason
			partial = true
			broken[r.RelPath] = true
		}
		if prev, ok := last[r.RelPath]; ok {
			if prev.AfterExists != r.BeforeExists || prev.After != r.Before || prev.AfterVersion == "" || r.BeforeVersion == "" || r.BeforeVersion != prev.AfterVersion {
				partial = true
				broken[r.RelPath] = true
			}
		} else {
			first[r.RelPath] = r
		}
		if f := first[r.RelPath]; f.BeforeExists && !r.AfterExists {
			partial = true
			broken[r.RelPath] = true
		}
		last[r.RelPath] = r
		out = append(out, r)
		sum += len(r.Before) + len(r.After)
		if sum > maxTurn {
			return nil, "quota", nil
		}
	}
	exact := 0
	filtered := out[:0]
	for _, r := range out {
		if broken[r.RelPath] {
			r.Before = ""
			r.After = ""
			r.BeforeVersion = ""
			r.AfterVersion = ""
			if r.Reason == "" {
				r.Reason = "uncertain"
			}
		} else {
			f, l := first[r.RelPath], last[r.RelPath]
			if f.Before == l.After && f.BeforeExists == l.AfterExists {
				continue
			}
			exact++
		}
		filtered = append(filtered, r)
	}
	if exact == 0 {
		return nil, "metadata", nil
	}
	if partial {
		return filtered, "partial", nil
	}
	return filtered, "ready", nil
}
