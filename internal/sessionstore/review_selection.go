package sessionstore

import "context"

type reviewSelection struct {
	session string
	ready   bool
}

// BeginReviewSelection is called ONLY by the native user-facing session watcher,
// not a model-exposed API. A pending or failed switch immediately revokes the
// old grant. A late watch completion can never reselect the previous session.
func BeginReviewSelection(s *Service, owner, id string) func(bool) {
	if s == nil || owner == "" {
		return func(bool) {}
	}
	s.reviewChoice.Lock()
	if id == "" || !ValidSessionID(id) {
		delete(s.reviewSelected, owner)
		s.reviewChoice.Unlock()
		return func(bool) {}
	}
	if s.reviewSelected == nil {
		s.reviewSelected = make(map[string]*reviewSelection)
	}
	entry := &reviewSelection{session: id}
	s.reviewSelected[owner] = entry
	s.reviewChoice.Unlock()
	return func(ok bool) {
		s.reviewChoice.Lock()
		defer s.reviewChoice.Unlock()
		if s.reviewSelected[owner] != entry {
			return
		}
		if !ok {
			delete(s.reviewSelected, owner)
			return
		}
		entry.ready = true
	}
}
func (s *Service) selectedReviewAccess(ctx context.Context, session, workspace string) (string, string, error) {
	owner := s.owner(ctx)
	selected := s.reviewSelected[owner]
	if selected == nil || !selected.ready || selected.session != session {
		return "", "", errReviewDenied
	}
	// The caller holds reviewChoice.RLock through the corresponding store operation.
	return s.reviewAccess(ctx, session, workspace)
}
func UnselectReviewSession(s *Service, owner, id string) {
	if s == nil || owner == "" {
		return
	}
	s.reviewChoice.Lock()
	defer s.reviewChoice.Unlock()
	if v := s.reviewSelected[owner]; v != nil && (id == "" || v.session == id) {
		delete(s.reviewSelected, owner)
	}
}

// CloseReviewOwner drops any plaintext pending receipts as the window leaves;
// it cannot grant or replay a mutation. Serialize against any checked write
// already in flight and leave durable metadata-only intent as uncertain.
func CloseReviewOwner(s *Service, owner string) {
	if s == nil || owner == "" {
		return
	}
	s.reviewLife.Lock()
	defer s.reviewLife.Unlock()
	UnselectReviewSession(s, owner, "")
	s.reviewMu.Lock()
	defer s.reviewMu.Unlock()
	for token, p := range s.reviewPending {
		if p.owner == owner {
			p.timer.Stop()
			p.records = nil
			p.ops = nil
			delete(s.reviewPending, token)
		}
	}
}
