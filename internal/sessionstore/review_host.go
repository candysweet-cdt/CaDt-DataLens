package sessionstore

import (
	"context"
	"crypto/rand"
	"datalens/internal/fileio"
	"datalens/internal/turnreview"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var errReviewDenied = errors.New("review identity or capability unavailable")

const maxReviewTickets = 16

type pendingReview struct {
	barrier                           string
	intent, intentFailed              bool
	configured                        *turnreview.Policy
	mu                                sync.Mutex
	owner, session, turn, scope, root string
	lease                             *sessionLeaseEntry
	gen                               int64
	ops                               map[string]struct{}
	records                           []turnreview.Record
	bytes                             int
	partial, closed                   bool
	timer                             *time.Timer
}
type ReviewSaveResult struct {
	Attempted bool                   `json:"attempted"`
	Saved     *fileio.SaveFileResult `json:"saved,omitempty"`
	Reason    string                 `json:"reason,omitempty"`
}

func ownedReviewLease(id, owner string) *sessionLeaseEntry {
	sessionLeaseMu.Lock()
	defer sessionLeaseMu.Unlock()
	if e := sessionLeases[id]; e != nil && owner != "" && e.holders[owner] > 0 {
		return e
	}
	return nil
}
func (s *Service) AITurnReviewBegin(ctx context.Context, session, turn, workspace string) (string, error) {
	s.reviewLife.RLock()
	defer s.reviewLife.RUnlock()
	if !reviewTokenID(turn) {
		return "", errReviewDenied
	}
	scope, root, err := s.reviewAccess(ctx, session, workspace)
	if err != nil {
		return "", err
	}
	owner := s.owner(ctx)
	lease := ownedReviewLease(session, owner)
	if lease == nil {
		return "", errReviewDenied
	}
	barrier, e := s.reviews.Barrier(scope, session)
	if e != nil {
		return "", e
	}
	s.reviewMu.Lock()
	defer s.reviewMu.Unlock()
	for key, p := range s.reviewPending {
		if p.session == session && p.turn == turn {
			if p.lease == lease && p.owner == owner && p.scope == scope {
				return key, nil
			}
			return "", errReviewDenied
		}
	}
	if len(s.reviewPending) >= maxReviewTickets {
		return "", errReviewDenied
	}
	sessionLeaseMu.Lock()
	if sessionLeases[session] != lease || lease.holders[owner] <= 0 || lease.reviewClaimed {
		sessionLeaseMu.Unlock()
		return "", errReviewDenied
	}
	lease.reviewClaimed = true
	sessionLeaseMu.Unlock()
	now := time.Now().UnixMicro()
	if now <= s.reviewNext {
		now = s.reviewNext + 1
	}
	s.reviewNext = now
	key := rand.Text()
	p := &pendingReview{barrier: barrier, owner: owner, session: session, scope: scope, root: root, turn: turn, lease: lease, gen: now, ops: make(map[string]struct{})}
	s.reviewPending[key] = p
	// Bounded idle/crashed window storage; never spawn polling goroutines.
	p.timer = time.AfterFunc(time.Hour, func() {
		s.reviewMu.Lock()
		if s.reviewPending[key] == p {
			delete(s.reviewPending, key)
		}
		s.reviewMu.Unlock()
	})
	return key, nil
}
func (s *Service) reviewTicket(ctx context.Context, session, turn, token string) (*pendingReview, error) {
	s.reviewMu.Lock()
	p := s.reviewPending[token]
	s.reviewMu.Unlock()
	if p == nil || p.owner != s.owner(ctx) || p.session != session || p.turn != turn {
		return nil, errReviewDenied
	}
	return p, nil
}

// A false attempted response is only produced before entering the mutation path.
// A rejected promise, stale lease, conflict, or unknown outcome must never retry.
func (s *Service) AITurnReviewSave(ctx context.Context, session, turn, token, opID, rel, content, eol string, bom bool, encoding, expected string, absent bool) (ReviewSaveResult, error) {
	s.reviewLife.RLock()
	defer s.reviewLife.RUnlock()
	stop := ReviewSaveResult{Attempted: true}
	p, err := s.reviewTicket(ctx, session, turn, token)
	if err != nil {
		return stop, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || !reviewTokenID(opID) || ownedReviewLease(session, p.owner) != p.lease {
		return stop, errReviewDenied
	}
	// Pin the exact lease across ordinary write + receipt. A normal stream
	// release cannot let a second owner race a receipt still in flight. Forced
	// window teardown invalidates it and is checked again before publication.
	sessionLeaseMu.Lock()
	if sessionLeases[session] != p.lease || p.lease.holders[p.owner] <= 0 {
		sessionLeaseMu.Unlock()
		return stop, errReviewDenied
	}
	p.lease.holders[p.owner]++
	sessionLeaseMu.Unlock()
	defer s.AISessionLeaseRelease(ctx, session)
	if _, dup := p.ops[opID]; dup {
		return stop, errors.New("duplicate review operation")
	}
	if len(p.ops) >= 256 {
		p.partial = true
		return ReviewSaveResult{Reason: "capacity"}, nil
	}
	p.ops[opID] = struct{}{}
	// Session metadata was resolved on Begin under this exact lease. Pin the
	// original real root here; do not rescan every session bucket for every
	// write. Seal rechecks persistent ownership. The window's current workspace
	// view is intentionally not part of the check (switching the view in a
	// multi-workspace window must not revoke an in-flight turn).
	if !matchesReviewRoot(p.root, p.scope) {
		return stop, errReviewDenied
	}
	if p.bytes+len(content) > 4<<20 {
		p.partial = true
		return ReviewSaveResult{Reason: "capacity"}, nil
	}
	path, ok := reviewCandidate(p.root, rel, s.deps.ReviewRoot)
	if !ok {
		p.partial = true
		return ReviewSaveResult{Reason: "not-captured"}, nil
	}
	// A crash between file publication and seal leaves only a bounded, opaque
	// "uncertain" marker. It is NOT authority to retry or resurrect a write.
	if !p.intent && !p.intentFailed {
		if e := s.reviews.Pending(p.scope, session, turn, p.gen, p.barrier); e != nil {
			p.intentFailed = true
		} else {
			p.intent = true
		}
	}
	if p.intentFailed {
		p.partial = true
		return ReviewSaveResult{Reason: "not-captured"}, nil
	}
	parentKey, keyErr := fileio.DirectoryReviewKey(filepath.Dir(path))
	if keyErr != nil {
		p.partial = true
		return ReviewSaveResult{Reason: "not-captured"}, nil
	}
	allowed := func() bool {
		candidate, ok := reviewCandidate(p.root, rel, s.deps.ReviewRoot)
		stable, kerr := fileio.DirectoryReviewKey(filepath.Dir(path))
		if kerr != nil || parentKey != stable {
			return false
		}
		return ok && sameReviewPath(path, candidate) && ownedReviewLease(session, p.owner) == p.lease && matchesReviewRoot(p.root, p.scope)
	}
	saved, r, err := fileio.SaveTextWithReceipt(path, content, eol, bom, encoding, expected, absent, allowed)
	if errors.Is(err, fileio.ErrReceiptUnavailable) {
		if ownedReviewLease(session, p.owner) != p.lease || !matchesReviewRoot(p.root, p.scope) {
			return stop, errReviewDenied
		}
		p.partial = true
		return ReviewSaveResult{Reason: "not-captured"}, nil
	}
	if err != nil {
		p.partial = true
		return stop, err
	}
	stop.Saved = saved
	if r == nil {
		if saved != nil && saved.OK {
			p.partial = true
		}
		return stop, nil
	}
	if p.bytes+len(r.Before)+len(r.After) > 4<<20 {
		p.partial = true
		return stop, nil
	}
	kind := "modify"
	if !r.BeforeExists {
		kind = "create"
	}
	evidence := "observed"
	if kind == "create" {
		evidence = "created"
	}
	p.records = append(p.records, turnreview.Record{Evidence: evidence, OpID: opID, RelPath: filepath.ToSlash(rel), Kind: kind, Before: r.Before, After: r.After, BeforeExists: r.BeforeExists, AfterExists: true, BeforeVersion: r.BeforeVersion, AfterVersion: r.AfterVersion})
	p.bytes += len(r.Before) + len(r.After)
	return stop, nil
}

// Seal may run after the stream releases its lease. It can publish only the
// already captured bytes, once; storage rejects stale generations.
func (s *Service) AITurnReviewSeal(ctx context.Context, session, turn, token string, partial, history bool, n, days int) (turnreview.Review, error) {
	s.reviewLife.RLock()
	defer s.reviewLife.RUnlock()
	p, err := s.reviewTicket(ctx, session, turn, token)
	if err != nil {
		return turnreview.Review{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return turnreview.Review{}, errReviewDenied
	}
	scope, _, err := s.reviewAccess(ctx, session, p.root)
	if err != nil || scope != p.scope {
		return turnreview.Review{}, errReviewDenied
	}
	p.closed = true
	s.reviewMu.Lock()
	delete(s.reviewPending, token)
	p.timer.Stop()
	s.reviewMu.Unlock()
	policy := turnreview.Policy{Partial: partial || p.partial, History: history, MaxTurns: n, Days: days}
	if p.configured != nil {
		partial := policy.Partial
		policy = *p.configured
		policy.Partial = partial
	}
	if p.intentFailed {
		p.records = nil
		p.ops = nil
		return turnreview.Review{Status: "unavailable", Turn: turn, Generation: p.gen}, nil
	}
	review, err := s.reviews.Publish(p.scope, session, turn, p.gen, p.records, policy)
	p.records = nil
	p.ops = nil
	for i := range review.Records {
		review.Records[i].Before = ""
		review.Records[i].After = ""
	}
	return review, err
}
func (s *Service) AITurnReviewRead(ctx context.Context, session, turn, workspace string) (turnreview.Review, error) {
	s.reviewLife.RLock()
	defer s.reviewLife.RUnlock()
	s.reviewChoice.RLock()
	defer s.reviewChoice.RUnlock()
	scope, _, err := s.selectedReviewAccess(ctx, session, workspace)
	if err != nil || !reviewTokenID(turn) {
		return turnreview.Review{}, errReviewDenied
	}
	return s.reviews.Read(scope, session, turn)
}
func (s *Service) AITurnReviewPolicy(ctx context.Context, session, workspace string, history bool, n, days int) error {
	s.reviewLife.Lock()
	defer s.reviewLife.Unlock()
	s.reviewChoice.RLock()
	defer s.reviewChoice.RUnlock()
	scope, _, err := s.selectedReviewAccess(ctx, session, workspace)
	if err != nil {
		return err
	}
	policy := turnreview.Policy{History: history, MaxTurns: n, Days: days}
	if err := s.reviews.Configure(scope, session, policy); err != nil {
		return err
	}
	s.reviewMu.Lock()
	defer s.reviewMu.Unlock()
	for _, p := range s.reviewPending {
		if p.session == session && p.scope == scope {
			p.configured = &policy
		}
	}
	return nil
}
func (s *Service) AITurnReviewPin(ctx context.Context, session, turn, workspace string, pin bool) error {
	s.reviewLife.RLock()
	defer s.reviewLife.RUnlock()
	s.reviewChoice.RLock()
	defer s.reviewChoice.RUnlock()
	scope, _, err := s.selectedReviewAccess(ctx, session, workspace)
	if err != nil || !reviewTokenID(turn) {
		return errReviewDenied
	}
	return s.reviews.Pin(scope, session, turn, pin)
}
func (s *Service) AITurnReviewClear(ctx context.Context, session, workspace string) error {
	s.reviewLife.Lock()
	defer s.reviewLife.Unlock()
	s.reviewChoice.RLock()
	defer s.reviewChoice.RUnlock()
	scope, _, err := s.selectedReviewAccess(ctx, session, workspace)
	if err != nil {
		return err
	}
	s.dropPendingReviews(session)
	return s.reviews.ClearSession(scope, session)
}
func (s *Service) dropPendingReviews(id string) {
	s.reviewMu.Lock()
	defer s.reviewMu.Unlock()
	for token, p := range s.reviewPending {
		if id == "" || p.session == id {
			p.timer.Stop()
			delete(s.reviewPending, token)
		}
	}
}

// Caller serializes delete against Begin/Seal/Read; tombstones also cover
// delayed publications in the persisted store across service instances.
func (s *Service) dropDeletedReview(id string) error {
	if s.reviews == nil {
		return nil
	}
	s.dropPendingReviews(id)
	if strings.TrimSpace(id) == "" {
		return s.reviews.ClearAll()
	}
	return s.reviews.ClearSessionID(id)
}
