package turnreview

// ClearSessionID revokes a deleted session across all workspaces. The
// tombstone also rejects late first publication for that ID. The host owns
// session existence; a recreated conversation must use a new session ID.
func (s *Store) ClearSessionID(session string) error {
	if !id(session) {
		return ErrInvalid
	}
	tag := key("session-id", session)
	l, i, e := s.open()
	if e != nil {
		return e
	}
	defer l.Release()
	if _, found := i.Deleted[tag]; !found && len(i.Deleted) >= maxSessions {
		return ErrFull
	}
	i.Deleted[tag] = true
	for k, v := range i.Entries {
		if (live(v) || v.Issuer != "") && i.Owners[v.Owner].SessionTag == tag {
			retire(i, k, "cleared")
		}
	}
	if e = s.save(i); e != nil {
		return e
	}
	return s.drain(i)
}

// ClearAll revokes every existing receipt. Admission-time session existence
// checks are still required for an unobserved, never-published session ID.
func (s *Store) ClearAll() error {
	l, i, e := s.open()
	if e != nil {
		return e
	}
	defer l.Release()
	if i.ClearEpoch == ^uint64(0) {
		return ErrFull
	}
	i.ClearEpoch++
	for k, v := range i.Entries {
		if live(v) || v.Issuer != "" {
			retire(i, k, "cleared")
		}
	}
	// Seal known owners even if tombstones for unrelated former sessions fill
	// the ID table. A deleted owner is never re-used. Host gates new identities.
	for k, o := range i.Owners {
		o.Deleted = true
		i.Owners[k] = o
	}
	if e = s.save(i); e != nil {
		return e
	}
	return s.drain(i)
}
