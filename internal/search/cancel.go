package search

// cancel.go：搜索任务生命周期与取消（AI search_text 的 requestID 注册表）。
//
// 前端每次 search_text 调用生成一个 requestID 随 SearchOptions.RequestID 下传；Go 侧为它
// 注册独立的 context，扫描（遍历 / worker 队列 / 文件读取 / 大文件分块 / 页生成）都检查
// ctx.Done()。用户停止生成时前端调 CancelSearch(requestID) 立即取消；重复取消幂等，未知
// ID 不报错。取消先于注册到达时用短 TTL 的 tombstone 兜住竞态（见 CancelSearch）。
//
// 隔离：requestID 由调用方生成（UUID），一次搜索一个；注册表按 ID 精确查找，不同会话 /
// 窗口的搜索互不干扰。用户取消返回 cancelled 状态，绝不解释成「零命中」；30 秒软截止
// （deadline）是另一条路径——停止投递但保留已有结果并标不完整。

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"
)

// ErrDuplicateRequestID：非空 requestID 已有在飞任务占用，第二个请求被拒绝（不启动任何
// 扫描 / 遍历 / 缓存操作，不覆盖原任务登记）。与「预取消 tombstone」区分：后者返回已取消
// 的 context（取消结果），重复 ID 是错误。
var ErrDuplicateRequestID = errors.New("重复的搜索请求 ID：同一 requestId 的搜索仍在执行中")

const (
	// searchPendingCancelTTL：取消先于注册到达的 tombstone 存活时间（超过即视为过期清理）。
	searchPendingCancelTTL = 30 * time.Second
	// searchPendingCancelCap：tombstone 表上限（FIFO 淘汰），防止恶意/异常调用无限增长。
	searchPendingCancelCap = 64
)

type searchTask struct {
	cancel context.CancelFunc
}

// searchTaskRegistry 管理 in-flight 搜索任务与「提前到达的取消」。
type searchTaskRegistry struct {
	mu      sync.Mutex
	active  map[string]*searchTask
	pending map[string]time.Time
	order   []string
}

func newSearchTaskRegistry() *searchTaskRegistry {
	return &searchTaskRegistry{active: map[string]*searchTask{}, pending: map[string]time.Time{}}
}

// taskRegistry 懒初始化 Searcher 的任务注册表。
func (s *Searcher) taskRegistry() *searchTaskRegistry {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	if s.tasks == nil {
		s.tasks = newSearchTaskRegistry()
	}
	return s.tasks
}

// beginSearchTask 为 requestID 注册任务并返回该次搜索的 context 与清理函数。
// requestID 为空表示调用方不需要取消能力：返回可取消的独立 context，不登记进注册表。
// 若该 requestID 的取消已提前到达（竞态），返回的 context 立即处于已取消状态。
// 非空 requestID 已有在飞任务时返回 ErrDuplicateRequestID：第二个请求被拒绝，不启动任何
// 工作，也不覆盖 / 取消 / 清理原任务的登记（原任务仍可被 CancelSearch 正常取消）。
func (s *Searcher) beginSearchTask(requestID string) (context.Context, func(), error) {
	requestID = strings.TrimSpace(requestID)
	ctx, cancel := context.WithCancel(context.Background())
	if requestID == "" {
		return ctx, cancel, nil
	}
	reg := s.taskRegistry()
	now := time.Now()
	reg.mu.Lock()
	reg.purgeLocked(now)
	if _, pre := reg.pending[requestID]; pre {
		delete(reg.pending, requestID)
		cancel() // 取消先到：立即进入已取消状态，不登记 active
		reg.mu.Unlock()
		return ctx, cancel, nil
	}
	if _, dup := reg.active[requestID]; dup {
		// 重复 requestID：明确拒绝第二个请求，不顶掉已有任务。
		reg.mu.Unlock()
		cancel()
		return nil, nil, ErrDuplicateRequestID
	}
	task := &searchTask{cancel: cancel}
	reg.active[requestID] = task
	reg.mu.Unlock()
	cleanup := func() {
		reg.mu.Lock()
		if cur, ok := reg.active[requestID]; ok && cur == task {
			delete(reg.active, requestID)
		}
		reg.mu.Unlock()
		cancel()
	}
	return ctx, cleanup, nil
}

// CancelSearch 取消 requestID 对应的在飞搜索。幂等；任务不存在（已完成或从未注册）时
// 记一条带 TTL 的 tombstone 并返回 false，不产生错误——覆盖「取消先于注册到达」的竞态。
func (s *Searcher) CancelSearch(requestID string) bool {
	requestID = strings.TrimSpace(requestID)
	if requestID == "" {
		return false
	}
	reg := s.taskRegistry()
	now := time.Now()
	reg.mu.Lock()
	defer reg.mu.Unlock()
	reg.purgeLocked(now)
	if t, ok := reg.active[requestID]; ok {
		t.cancel()
		return true
	}
	if _, exists := reg.pending[requestID]; !exists {
		reg.pending[requestID] = now
		reg.order = append(reg.order, requestID)
	}
	for len(reg.order) > searchPendingCancelCap {
		old := reg.order[0]
		reg.order = reg.order[1:]
		delete(reg.pending, old)
	}
	return false
}

// purgeLocked 清理过期的 tombstone（按登记顺序，时间戳单调递增，队头过期即全部过期）。
func (reg *searchTaskRegistry) purgeLocked(now time.Time) {
	for len(reg.order) > 0 {
		id := reg.order[0]
		ts, ok := reg.pending[id]
		if !ok {
			reg.order = reg.order[1:]
			continue
		}
		if now.Sub(ts) <= searchPendingCancelTTL {
			break
		}
		delete(reg.pending, id)
		reg.order = reg.order[1:]
	}
}

// activeTaskCount 是测试接缝：当前处于 active 的搜索任务数（不含 pending tombstone）。
func (s *Searcher) activeTaskCount() int {
	reg := s.taskRegistry()
	reg.mu.Lock()
	defer reg.mu.Unlock()
	return len(reg.active)
}

// pendingCancelCount 是测试接缝：尚未被消费的提前取消 tombstone 数量。
func (s *Searcher) pendingCancelCount() int {
	reg := s.taskRegistry()
	reg.mu.Lock()
	defer reg.mu.Unlock()
	return len(reg.pending)
}
