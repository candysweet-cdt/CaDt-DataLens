package turnreview

import (
	"errors"
	"os"
	"strconv"
)

var ErrClosed = errors.New("turn review intent unavailable or already closed")

// Pending is a metadata-only receipt issued before the first controlled
// mutation. It holds no path, code, action, or replay capability. A new
// process can display "uncertain" but cannot take over a former issuer's
// unfinished operation. A Store must be shared by capture and finalization.
func (s *Store) Pending(scope, session, turn string, generation int64, expectedEpoch ...string) error {
	own, k, e := coords(scope, session, turn)
	if e != nil || generation <= 0 {
		return ErrInvalid
	}
	l, i, e := s.open()
	if e != nil {
		return e
	}
	defer l.Release()
	o, ok := i.Owners[own]
	tag := key("session-id", session)
	epoch := epochFor(own, i.ClearEpoch, o.ClearEpoch)
	if len(expectedEpoch) > 1 || (len(expectedEpoch) == 1 && expectedEpoch[0] != epoch) || (len(expectedEpoch) == 0 && (i.ClearEpoch != 0 || o.ClearEpoch != 0)) {
		return ErrClosed
	}
	if i.Deleted[tag] || o.Deleted || generation <= o.High {
		return ErrClosed
	}
	if v, has := i.Entries[k]; has {
		if v.Generation == generation && v.Issuer == s.issuer && v.Status == "uncertain" {
			return nil
		}
		return ErrClosed
	}
	for _, v := range i.Entries {
		if v.Owner == own && v.Generation == generation {
			return ErrClosed
		}
	}
	if !ok && len(i.Owners) >= maxSessions {
		return ErrFull
	}
	if !i.roomForEntry() {
		return ErrFull
	}
	o = i.Owners[own]
	if generation <= o.High {
		return ErrClosed
	}
	o.SessionTag = tag
	i.Owners[own] = o
	i.Entries[k] = entry{Issuer: s.issuer, Owner: own, Status: "uncertain", Generation: generation, At: s.now().UTC().UnixMilli()}
	return s.save(i)
}

func epochFor(own string, global, local uint64) string {
	return key("clear-generation/v1", own, strconv.FormatUint(global, 10), strconv.FormatUint(local, 10))
}

// Barrier snapshots the clear generation at logical turn start, without
// issuing a write intent, retaining a path/body, or running a collection.
// Pending compares this token under the same cross-process lock as Clear.
func (s *Store) Barrier(scope, session string) (string, error) {
	own, _, e := coords(scope, session, "epoch")
	if e != nil {
		return "", e
	}
	if _, e = os.Lstat(s.root); errors.Is(e, os.ErrNotExist) {
		return epochFor(own, 0, 0), nil
	} else if e != nil {
		return "", e
	}
	l, e := s.lock()
	if e != nil {
		return "", e
	}
	defer l.Release()
	i, e := s.load()
	if e != nil {
		return "", e
	}
	o := i.Owners[own]
	if o.Deleted || i.Deleted[key("session-id", session)] {
		return "", ErrClosed
	}
	return epochFor(own, i.ClearEpoch, o.ClearEpoch), nil
}
