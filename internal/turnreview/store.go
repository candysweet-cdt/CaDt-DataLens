package turnreview

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"slices"
)

func coords(scope, session, turn string) (string, string, error) {
	if !id(scope) || !id(session) || !id(turn) {
		return "", "", ErrInvalid
	}
	return key("scope-session", scope, session), key("turn", scope, session, turn), nil
}
func result(turn, status string, g, at int64) Review {
	return Review{Turn: turn, Status: status, Generation: g, SealedAt: at}
}
func (s *Store) readBody(k, turn string, v entry) (Review, error) {
	r := result(turn, v.Status, v.Generation, v.At)
	if !live(v) {
		return r, nil
	}
	b, e := boundedRead(s.body(k), maxTurn)
	if e != nil || int64(len(b)) != v.Size || digest(b) != v.Digest {
		return result(turn, "unavailable", v.Generation, v.At), ErrCorrupt
	}
	b, e = decodeBody(b)
	if e != nil {
		return result(turn, "unavailable", v.Generation, v.At), ErrCorrupt
	}
	var body payload
	if json.Unmarshal(b, &body) != nil || body.Key != k || body.Review.Turn != turn || body.Review.Generation != v.Generation || body.Review.Status != v.Status || body.Review.SealedAt != v.At {
		return result(turn, "unavailable", v.Generation, v.At), ErrCorrupt
	}
	if v.Status == "ready" {
		for _, rec := range body.Review.Records {
			if rec.Evidence != "created" || rec.Kind != "create" || rec.BeforeExists || !rec.AfterExists || rec.AfterVersion == "" {
				return result(turn, "unavailable", v.Generation, v.At), ErrCorrupt
			}
		}
	}
	body.Review.Pinned = v.Pinned
	return body.Review, nil
}

type payload struct {
	Key    string `json:"key"`
	Review Review `json:"review"`
}

func (s *Store) Read(scope, session, turn string) (Review, error) {
	_, k, e := coords(scope, session, turn)
	if e != nil {
		return Review{}, e
	}
	l, i, e := s.open()
	if e != nil {
		return Review{}, e
	}
	defer l.Release()
	v, ok := i.Entries[k]
	if !ok {
		return result(turn, "missing", 0, 0), nil
	}
	r, e := s.readBody(k, turn, v)
	r.History = i.Owners[v.Owner].Policy.History
	return r, e
}
func (s *Store) admit(i *index, own string, size int64) (bool, error) {
	so, gl := i.sizes(own)
	fits := func() bool { return so+size <= s.sessionLimit && gl+size <= s.globalLimit }
	if fits() {
		return true, nil
	}
	// Plan first. Never discard another owner's last complete body, or any
	// unrelated history when reclaiming it would still not admit this new body.
	protected := map[string]string{}
	for k, v := range i.Entries {
		if v.Status == "ready" {
			p := protected[v.Owner]
			if p == "" || i.Entries[p].Generation < v.Generation {
				protected[v.Owner] = k
			}
		}
	}
	keys := i.ordered("")
	remove := map[string]bool{}
	take := func(k string) {
		v := i.Entries[k]
		remove[k] = true
		gl -= v.Size
		if v.Owner == own {
			so -= v.Size
		}
	}
	for _, k := range keys {
		if so+size <= s.sessionLimit {
			break
		}
		v := i.Entries[k]
		if v.Owner == own && protected[own] != k {
			take(k)
		}
	}
	for _, k := range keys {
		if gl+size <= s.globalLimit {
			break
		}
		v := i.Entries[k]
		if !remove[k] && protected[v.Owner] != k {
			take(k)
		}
	}
	if !fits() {
		return false, nil
	}
	for k := range remove {
		retire(i, k, "quota")
	}
	if e := s.save(i); e != nil {
		return false, e
	}
	if e := s.drain(i); e != nil {
		return false, e
	}
	so, gl = i.sizes(own)
	return fits(), nil
}
func (s *Store) Publish(scope, session, turn string, generation int64, records []Record, policy Policy) (Review, error) {
	own, k, err := coords(scope, session, turn)
	if err != nil || generation <= 0 {
		return Review{}, ErrInvalid
	}
	rec, status, err := prepare(records, policy.Partial)
	if err != nil {
		return Review{}, err
	}

	l, i, err := s.open()
	if err != nil {
		return Review{}, err
	}
	defer l.Release()
	o, exists := i.Owners[own]
	if o.Explicit {
		policy = o.Policy
	}
	if status == "partial" && !policy.History {
		status = "metadata"
		rec = nil
	}
	v, has := i.Entries[k]
	intent := has && v.Issuer != ""
	if has && !intent {
		if v.Generation != generation {
			return Review{}, ErrInvalid
		}
		r, err := s.readBody(k, turn, v)
		if err != nil {
			return r, err
		}
		r.History = o.Policy.History
		if live(v) {
			if status != r.Status || !slices.Equal(rec, r.Records) {
				return Review{}, ErrInvalid
			}
		}
		return r, nil
	}
	if intent && (v.Generation != generation || v.Issuer != s.issuer) {
		return result(turn, "uncertain", generation, v.At), ErrClosed
	}
	tag := key("session-id", session)
	if i.Deleted[tag] || o.Deleted || (!intent && (o.ClearEpoch != 0 || i.ClearEpoch != 0)) {
		return result(turn, "cleared", generation, 0), nil
	}
	o.SessionTag = tag
	if generation <= o.High {
		return result(turn, "superseded", generation, 0), nil
	}
	if !exists && len(i.Owners) >= maxSessions {
		return result(turn, "quota", generation, 0), ErrFull
	}
	if !intent && !i.roomForEntry() {
		return result(turn, "quota", generation, 0), ErrFull
	}
	if floor := i.Owners[own].High; floor > o.High {
		o.High = floor
		if generation <= floor {
			return result(turn, "superseded", generation, 0), nil
		}
	}
	for other, previous := range i.Entries {
		if other != k && previous.Owner == own && previous.Generation == generation {
			return Review{}, ErrInvalid
		}
	}
	if !intent && (status == "ready" || status == "partial") {
		return result(turn, "uncertain", generation, 0), ErrClosed
	}
	at := s.now().UTC().UnixMilli()
	if at <= 0 {
		return Review{}, ErrInvalid
	}
	policy.Partial = false
	changedPolicy := exists && o.Policy != policy
	o.Policy = policy
	i.Owners[own] = o
	if changedPolicy {
		i.apply(own)
		if err = s.save(i); err != nil {
			return Review{}, err
		}
		if err = s.collect(i, at); err != nil {
			return Review{}, err
		}
	}
	r := result(turn, status, generation, at)
	r.History = policy.History
	r.Records = rec
	if !live(entry{Status: status}) {
		return s.note(i, own, k, r)
	}
	b, err := json.Marshal(payload{k, r})
	if err != nil {
		return Review{}, err
	}
	if len(b) > maxTurn {
		return s.note(i, own, k, result(turn, "quota", generation, at))
	}
	sealed, err := encodeBody(b)
	if err != nil {
		return Review{}, err
	}
	if len(sealed) > maxTurn {
		return s.note(i, own, k, result(turn, "quota", generation, at))
	}
	ok, err := s.admit(i, own, int64(len(sealed)))
	if err != nil {
		return Review{}, err
	}
	if !ok {
		return s.note(i, own, k, result(turn, "quota", generation, at))
	}
	// Phase 1: journal a single immutable destination. A crash before phase 2
	// leaves the prior receipt valid and no unidentifiable source-text staging.
	i.Pending = k
	if err = s.save(i); err != nil {
		return Review{}, err
	}
	if err = s.writeVerified(k, sealed, b); err != nil {
		return Review{}, err
	}
	o.High = generation
	i.Owners[own] = o
	i.Entries[k] = entry{Owner: own, Generation: generation, At: at, Size: int64(len(sealed)), Digest: digest(sealed), Status: r.Status}
	// Phase 2: one atomic manifest switches the generation and retires old
	// grants. Physical unlink happens only after the new receipt is visible.
	i.Pending = ""
	i.apply(own)
	if err = s.save(i); err != nil {
		return Review{}, err
	}
	if err = s.drain(i); err != nil {
		return Review{}, err
	}
	return r, nil
}
func (s *Store) note(i *index, own, k string, r Review) (Review, error) {
	i.Entries[k] = entry{Owner: own, Generation: r.Generation, At: r.SealedAt, Status: r.Status}
	return r, s.save(i)
}
func (s *Store) writeVerified(k string, b, plain []byte) error {
	if _, e := os.Lstat(s.body(k)); !errors.Is(e, os.ErrNotExist) {
		return ErrCorrupt
	}
	if e := s.replacePrivate(s.path(".body-stage"), s.body(k), b); e != nil {
		return e
	}
	check, e := boundedRead(s.body(k), maxTurn)
	if e != nil {
		return e
	}
	if !bytes.Equal(check, b) {
		return ErrCorrupt
	}
	decoded, e := decodeBody(check)
	if e != nil || !bytes.Equal(plain, decoded) {
		return ErrCorrupt
	}
	return nil
}

// Configure applies new limits against the original seal time. Changes take
// effect under the same lock as reads/publication, including across processes.
func (s *Store) Configure(scope, session string, p Policy) error {
	own, _, e := coords(scope, session, "settings")
	if e != nil {
		return e
	}
	l, i, e := s.open()
	if e != nil {
		return e
	}
	defer l.Release()
	o, ok := i.Owners[own]
	if !ok && len(i.Owners) >= maxSessions {
		return ErrFull
	}
	o.SessionTag = key("session-id", session)
	o.Explicit = true
	p.Partial = false
	o.Policy = p
	i.Owners[own] = o
	i.apply(own)
	if e = s.save(i); e != nil {
		return e
	}
	return s.collect(i, s.now().UTC().UnixMilli())
}
func (s *Store) Pin(scope, session, turn string, pinned bool) error {
	own, k, e := coords(scope, session, turn)
	if e != nil {
		return e
	}
	l, i, e := s.open()
	if e != nil {
		return e
	}
	defer l.Release()
	v, ok := i.Entries[k]
	if !ok || !live(v) || !i.Owners[own].Policy.History {
		return ErrInvalid
	}
	v.Pinned = pinned
	i.Entries[k] = v
	return s.save(i)
}

// ClearSession revokes only this cache's bodies, not the chat/turn metadata.
// Retain the generation barrier, so a stale publish cannot resurrect bodies.
func (s *Store) ClearSession(scope, session string) error {
	own, _, e := coords(scope, session, "clear")
	if e != nil {
		return e
	}
	l, i, e := s.open()
	if e != nil {
		return e
	}
	defer l.Release()
	o, exists := i.Owners[own]
	if !exists && len(i.Owners) >= maxSessions {
		return ErrFull
	}
	o.SessionTag = key("session-id", session)
	if o.ClearEpoch == ^uint64(0) {
		return ErrFull
	}
	o.ClearEpoch++
	i.Owners[own] = o
	for k, v := range i.Entries {
		if v.Owner == own && (live(v) || v.Issuer != "") {
			retire(i, k, "cleared")
		}
	}
	if e = s.save(i); e != nil {
		return e
	}
	return s.drain(i)
}

// Sweep expires bodies that have not been reopened. No hidden ticker or scan
// of the workspace: the host may call this on startup/maintenance.
func (s *Store) Sweep() error {
	l, _, e := s.open()
	if e == nil {
		l.Release()
	}
	return e
}
