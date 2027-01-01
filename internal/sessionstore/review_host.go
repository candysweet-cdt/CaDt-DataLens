// 轮次审阅只持有可丢弃的差异，不持有文件写权。回执在内存聚合，封存才写私有存储。
// 读、清空和封存仍校验窗口、会话与真实目录身份。
package sessionstore

import (
	"context"
	"crypto/rand"
	"datalens/internal/fileio"
	"datalens/internal/turnreview"
	"errors"
	"path/filepath"
	"strings"
	"time"
)

var errReviewDenied = errors.New("review identity or capability unavailable")

const maxReviewTickets = 16

type pendingReview struct {
	barrier, token                    string
	configured                        *turnreview.Policy
	owner, session, turn, scope, root string
	lease                             *sessionLeaseEntry
	gen                               int64
	records                           []turnreview.Record
	bytes                             int
	partial                           bool
	timer                             *time.Timer
}

type writeObserver struct {
	*pendingReview
	parent string
}

// 计时器只回收失去原租约且未正常封存的记录。长时间等待审批也不算失活。
func (s *Service) reapReview(p *pendingReview) {
	s.reviewMu.Lock()
	defer s.reviewMu.Unlock()
	if s.reviewPending[p.token] != p {
		return
	}
	if ownsTurnLease(p.lease, p.session, p.owner) {
		p.timer.Reset(time.Hour)
		return
	}
	delete(s.reviewPending, p.token)
	p.records = nil
}

func (s *Service) observerFor(ctx context.Context, w *TurnFileWrite, lease *sessionLeaseEntry) *pendingReview {
	// 同一租约的首次采集串行，不在进程共享锁内查会话元数据或读审阅索引。
	lease.reviewInit.Lock()
	defer lease.reviewInit.Unlock()
	s.reviewMu.Lock()
	for _, p := range s.reviewPending {
		if p.lease == lease && p.session == w.Session && p.owner == s.owner(ctx) && p.turn == w.Turn && sameReviewPath(p.root, w.Workspace) {
			s.reviewMu.Unlock()
			return p
		}
	}
	s.reviewMu.Unlock()
	if lease.reviewClaimed {
		return nil
	}
	lease.reviewClaimed = true
	scope, root, err := s.reviewAccess(ctx, w.Session, w.Workspace)
	if err != nil {
		return nil
	}
	barrier, err := s.reviews.TryReviewBarrier(scope, w.Session)
	if err != nil {
		return nil
	}
	s.reviewMu.Lock()
	defer s.reviewMu.Unlock()
	if len(s.reviewPending) >= maxReviewTickets {
		return nil
	}
	s.reviewNext = max(s.reviewNext+1, time.Now().UnixMicro())
	p := &pendingReview{token: rand.Text(), barrier: barrier, owner: s.owner(ctx), session: w.Session, scope: scope, root: root, turn: w.Turn, lease: lease, gen: s.reviewNext}
	s.reviewPending[p.token] = p
	p.timer = time.AfterFunc(time.Hour, func() { s.reapReview(p) })
	return p
}

func (s *Service) observeTurnWrite(ctx context.Context, w *TurnFileWrite, lease *sessionLeaseEntry) *writeObserver {
	if s.reviews == nil || !reviewTokenID(w.Turn) || w.Rel == "" || !s.reviewLife.TryRLock() {
		return nil
	}
	defer s.reviewLife.RUnlock()
	// 审阅路径必须来自已审批的绝对目标，不接受额外的路径探测。
	if !filepath.IsAbs(w.Workspace) || !filepath.IsLocal(w.Rel) || !sameReviewPath(w.Path, filepath.Join(w.Workspace, w.Rel)) {
		return nil
	}
	// 先过滤不可收集的路径，避免仅操作私有文件的会话占用待封存名额。
	candidate, ok := reviewCandidate(w.Workspace, w.Rel, s.deps.ReviewRoot)
	if !ok || !sameReviewPath(w.Path, candidate) {
		return nil
	}
	p := s.observerFor(ctx, w, lease)
	if p == nil || !matchesReviewRoot(p.root, p.scope) {
		return nil
	}
	parent, err := fileio.DirectoryReviewKey(filepath.Dir(w.Path))
	if err != nil {
		return nil
	}
	return &writeObserver{pendingReview: p, parent: parent}
}

// 清空、关闭和封存均可先于回执返回；只允许追加到原对象，不得重建已撤销的记录。
func (s *Service) recordTurnWrite(o *writeObserver, w *TurnFileWrite, r *fileio.WriteReceipt) bool {
	if r == nil || !s.reviewLife.TryRLock() {
		return false
	}
	defer s.reviewLife.RUnlock()
	parent, err := fileio.DirectoryReviewKey(filepath.Dir(w.Path))
	candidate, ok := reviewCandidate(o.root, w.Rel, s.deps.ReviewRoot)
	if err != nil || parent != o.parent || !ok || !sameReviewPath(w.Path, candidate) || !matchesReviewRoot(o.root, o.scope) {
		return false
	}
	s.reviewMu.Lock()
	defer s.reviewMu.Unlock()
	p := o.pendingReview
	if s.reviewPending[p.token] != p || !ownsTurnLease(p.lease, p.session, p.owner) {
		return false
	}
	kind, evidence := "modify", "observed"
	if !r.BeforeExists {
		kind, evidence = "create", "created"
	}
	next := turnreview.Record{Evidence: evidence, OpID: w.OpID, RelPath: w.Rel, Kind: kind, Before: r.Before, After: r.After, BeforeExists: r.BeforeExists, AfterExists: true, BeforeVersion: r.BeforeVersion, AfterVersion: r.AfterVersion}
	return p.appendRecord(next)
}

// 高频连续编辑只保留首尾，避免几十次小改吃掉整轮预算。先核对字节与版本，断链交存储层剔除。
func (p *pendingReview) appendRecord(next turnreview.Record) bool {
	for i := len(p.records) - 1; i >= 0; i-- {
		prev := &p.records[i]
		if prev.RelPath != next.RelPath {
			continue
		}
		if prev.AfterVersion == "" || prev.AfterVersion != next.BeforeVersion || prev.After != next.Before {
			break
		}
		size := p.bytes + len(next.After) - len(prev.After)
		if size > 3<<20 {
			p.partial = true
			return false
		}
		prev.After, prev.AfterVersion = next.After, next.AfterVersion
		prev.Evidence = "observed"
		p.bytes = size
		return true
	}
	size := p.bytes + len(next.Before) + len(next.After)
	if len(p.records) >= 256 || size > 3<<20 {
		p.partial = true
		return false
	}
	p.records = append(p.records, next)
	p.bytes = size
	return true
}

// 回合结束后异步调用。先摘下内存记录，再进行耗时的存储操作；不再阻塞下一轮文件写入。
func (s *Service) AITurnReviewSeal(ctx context.Context, session, turn, token string, partial, history bool, n, days int) (turnreview.Review, error) {
	s.reviewLife.RLock()
	defer s.reviewLife.RUnlock()
	s.reviewMu.Lock()
	p := s.reviewPending[token]
	if p == nil || p.owner != s.owner(ctx) || p.session != session || p.turn != turn {
		s.reviewMu.Unlock()
		return turnreview.Review{}, errReviewDenied
	}
	delete(s.reviewPending, token)
	p.timer.Stop()
	s.reviewMu.Unlock()
	scope, _, err := s.reviewAccess(ctx, session, p.root)
	if err != nil || scope != p.scope {
		return turnreview.Review{}, errReviewDenied
	}
	policy := turnreview.Policy{History: history, MaxTurns: n, Days: days}
	if p.configured != nil {
		policy = *p.configured
	}
	policy.Partial = partial || p.partial
	if len(p.records) == 0 {
		return turnreview.Review{Status: "metadata", Turn: turn}, nil
	}
	if err := s.reviews.Pending(p.scope, session, turn, p.gen, p.barrier); err != nil {
		return turnreview.Review{Status: "unavailable", Turn: turn}, err
	}
	review, err := s.reviews.Publish(p.scope, session, turn, p.gen, p.records, policy)
	review.Records = nil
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
			p.records = nil
			delete(s.reviewPending, token)
		}
	}
}

// 删除与采集、封存、读取互斥；跨实例由持久化墓碑拒绝迟到的封存。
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
