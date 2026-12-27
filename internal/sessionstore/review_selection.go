package sessionstore

import (
	"context"
	"datalens/internal/turnreview"
	"encoding/json"
	"strings"
)

// ReadSideReview 仅供原生宿主一次性确认后读取。保留主选择，拒绝跨根、过期选择或已卸载标签。
func ReadSideReview(ctx context.Context, s *Service, id, turn, workspace string, live func() bool, confirm func(string) bool) (turnreview.Review, error) {
	var empty turnreview.Review
	if s == nil || !ValidSessionID(id) || !strings.HasPrefix(id, "side-v1-") || !reviewTokenID(turn) || !live() {
		return empty, errReviewDenied
	}
	owner := s.owner(ctx)
	s.reviewChoice.RLock()
	selected := s.reviewSelected[owner]
	ready := selected != nil && selected.ready
	s.reviewChoice.RUnlock()
	if !ready {
		return empty, errReviewDenied
	}
	verify := func() (string, string, bool) {
		store, err := s.store()
		if err != nil {
			return "", "", false
		}
		dir, err := store.SessionDir(id)
		var meta struct {
			SideOf          string
			SideWorkVersion int
		}
		if err != nil || json.Unmarshal(store.sessionMetaRaw(dir, id), &meta) != nil ||
			meta.SideWorkVersion != 1 || meta.SideOf != selected.session {
			return "", "", false
		}
		scope, root, err := s.reviewAccess(ctx, id, workspace)
		parent, _, parentErr := s.reviewAccess(ctx, selected.session, workspace)
		return scope, root, err == nil && parentErr == nil && parent == scope
	}
	scope, root, ok := verify()
	if !ok || !confirm(root) || ctx.Err() != nil {
		return empty, errReviewDenied
	}
	s.reviewLife.RLock()
	defer s.reviewLife.RUnlock()
	s.reviewChoice.RLock()
	defer s.reviewChoice.RUnlock()
	current, _, ok := verify()
	if !ok || current != scope || s.reviewSelected[owner] != selected || !live() {
		return empty, errReviewDenied
	}
	result, err := s.reviews.Read(scope, id, turn)
	if !live() {
		return empty, errReviewDenied
	}
	return result, err
}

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
	if strings.HasPrefix(id, "side-v1-") {
		store, err := s.store()
		if err != nil {
			return func(bool) {}
		}
		dir, err := store.SessionDir(id)
		var meta struct{ SidePromoted bool }
		if err != nil || json.Unmarshal(store.sessionMetaRaw(dir, id), &meta) != nil || !meta.SidePromoted {
			return func(bool) {}
		}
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
