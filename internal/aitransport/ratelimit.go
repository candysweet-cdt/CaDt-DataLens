package aitransport

// 请求节流：让 429 尽量不发生，而不是发生了再重试。
//
// 为什么需要它：并发面比看上去大得多——主会话 × 会话数 + 最多 20 个子代理
// （ai-subagents） + 1 个自动审批分类器，全部落在同一个 baseURL+model 上；而 Go 侧
// 原先没有任何速率控制，只有「收到 429 之后」才退避重试（http.go 的 aiRetryDelay）。
//
// 两层：
//  1. RPM 滑动窗口：按 baseURL|model 记最近 60 秒的请求时刻，超阈值就排队。
//  2. 429 冻结：服务端用 Retry-After 明确说了「X 秒后再来」，冻结期内同 key 的请求
//     直接排队、不再往前撞。这层不需要用户配置，收益却最大。
//
// 与重试的关系是**叠加，不是替换**：限流器管事前预防，aiRetryDelay 管事后补救。
// 限流器覆盖不了网关侧配额抖动、网络错误与 5xx，所以重试逻辑一律保留。
//
// 已知边界：key 只取 baseURL+model+accountId——同一账号（无组时 accountId 为空）在
// 同一 URL 上用两个 key 仍会合并计数（保守方向，只会更少撞墙）；账号分组轮换的成员
// 各带自己的 profile id（Config.AccountID），天然各算一份。纯 RPM 不统计 token，
// TPM 需要「预估 + usage 回填」两段链路，留待二期。

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"
)

// rateWindow 是 RPM 的统计窗口。服务商的 rpm 是分钟窗，所以固定 60 秒。
const rateWindow = time.Minute

// rateQueuePoll 是排队重试的最小粒度：既是 ctx 的响应间隔，也是看门狗的喂食间隔。
const rateQueuePoll = 250 * time.Millisecond

// rateQueueTotalLimit 是单个请求累计排队等待的上限（技术等待，不是人工审批）。
// 没有上限时服务商长时间配额冻结会让请求无限轮询；测试可调小。
var rateQueueTotalLimit = 30 * time.Minute

// queueBudget 跨同一请求的重试累计排队时间（瞬时开始，不含模型正常响应耗时）。
type queueBudget struct {
	waited time.Duration
}

// 排队原因。两种等待的时间尺度差三个数量级，前端文案必须分开，
// 否则「服务商配额用尽 9.9 小时」会被写成「RPM 限流」，用户只会去删请求而不是等配额。
const (
	RateLimitKindRPM    = "rpm"
	RateLimitKindFrozen = "frozen"
)

type rateGate struct {
	// stamps 是窗口内的请求时刻，按时间递增（追加顺序天然有序）。
	stamps []time.Time
	// frozenUntil 是 429 回灌的冻结到期时刻。
	frozenUntil time.Time
	// predictInFlight 表示同一限流键已有一次预测在途：预测不排队，直接放弃。
	// 与 stamps 在同一临界区读写（见 tryAcquirePredict）。
	predictInFlight bool
}

type rateLimiter struct {
	mu    sync.Mutex
	gates map[string]*rateGate
}

var aiRateLimiter = &rateLimiter{gates: map[string]*rateGate{}}

// rateKey 决定「算作同一个配额的请求」：同一个 baseURL（协议+主机+路径）上的同一个模型，
// 再按账号（Config.AccountID，账号分组轮换的成员 profile id）分桶——两个成员即使
// 共用同一 baseURL+model 也各算一份 RPM/冻结（分组方案 docs/unfinished-plans/
// ai-api-key-rotation.md §3.3）。大小写归一避免 BaseURL 尾斜杠/大小写差异把计数拆成两份；
// accountId 为空（无组单账号）时退回旧口径，行为与分组上线前一致。
func rateKey(cfg Config) string {
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	return strings.ToLower(base) + "|" + strings.TrimSpace(cfg.Model) + "|" + strings.TrimSpace(cfg.AccountID)
}

// tryAcquire 判断此刻能否发请求。返回等待时长、是否放行、以及排队原因（放行时为空）。
// 放行时会记一次请求时刻（仅当 rpm > 0——不限速就不留账，避免无意义的内存增长）。
func (l *rateLimiter) tryAcquire(key string, rpm int) (time.Duration, bool, string) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	gate := l.gates[key]
	if gate == nil {
		gate = &rateGate{}
		l.gates[key] = gate
	}
	if now.Before(gate.frozenUntil) {
		return gate.frozenUntil.Sub(now), false, RateLimitKindFrozen
	}
	if rpm > 0 {
		cutoff := now.Add(-rateWindow)
		kept := gate.stamps[:0]
		for _, at := range gate.stamps {
			if at.After(cutoff) {
				kept = append(kept, at)
			}
		}
		gate.stamps = kept
		if len(gate.stamps) >= rpm {
			// 最早那次请求滑出窗口就能再发一次
			return gate.stamps[0].Add(rateWindow).Sub(now), false, RateLimitKindRPM
		}
		gate.stamps = append(gate.stamps, now)
	}
	return 0, true, ""
}

// tryAcquirePredict 是预测请求的**非排队**准入：不给名额就直接放弃，绝不排队等。
//
// 三条与普通请求不同的规则（在同一临界区里与冻结、普通请求计数一起判定）：
//   - 冻结期 / 同键已有预测在途：拒绝；
//   - 启用 RPM 时，窗口里必须**还剩至少两个名额**才计入一个——预测只是锦上添花，
//     不能把随后到达的普通请求挤到排队；
//   - 放行时按实际请求记账（rpm > 0 才留账，与 tryAcquire 同口径）。
func (l *rateLimiter) tryAcquirePredict(key string, rpm int) bool {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	gate := l.gates[key]
	if gate == nil {
		gate = &rateGate{}
		l.gates[key] = gate
	}
	if now.Before(gate.frozenUntil) || gate.predictInFlight {
		return false
	}
	if rpm > 0 {
		cutoff := now.Add(-rateWindow)
		kept := gate.stamps[:0]
		for _, at := range gate.stamps {
			if at.After(cutoff) {
				kept = append(kept, at)
			}
		}
		gate.stamps = kept
		// 留一个名额给普通请求：rpm=1 时预测永远不放行。
		if len(gate.stamps) >= rpm-1 {
			return false
		}
		gate.stamps = append(gate.stamps, now)
	}
	gate.predictInFlight = true
	return true
}

// releasePredict 释放同键的预测在途标记（终态、取消、失败都要调用）。
func (l *rateLimiter) releasePredict(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if gate := l.gates[key]; gate != nil {
		gate.predictInFlight = false
	}
}

// freezeUntil 由 429 分支回灌：把该 key 的窗口冻结到服务端要求的时刻。// 只延后不提前（多次 429 取最晚的那个）。
func (l *rateLimiter) freezeUntil(key string, until time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	gate := l.gates[key]
	if gate == nil {
		gate = &rateGate{}
		l.gates[key] = gate
	}
	if until.After(gate.frozenUntil) {
		gate.frozenUntil = until
	}
}

// resetRateLimiter 只给测试用：清空所有 key 的窗口与冻结态。
func resetRateLimiter() {
	aiRateLimiter = &rateLimiter{gates: map[string]*rateGate{}}
}

// acquireSlot 在真正发请求前拿名额；被限流时排队等待。
//
// 三个必须遵守的点：
//   - 等待中必须持续 touch 看门狗，否则空闲超时（types.go 的 ErrIdleTimeout，默认 300s、可在设置里配置）会把「排队中」的请求当成卡死直接杀掉；
//   - 等待必须能响应 ctx，否则用户点停止之后请求还会在队列里等着发出去；
//   - 排队时长要通知前端（ai-queue），否则用户看到的是纯空转，比 429 更像卡死。
func acquireSlot(ctx context.Context, cfg Config, id string, emit Emitter, touch func(), budgets ...*queueBudget) error {
	var budget *queueBudget
	if len(budgets) > 0 {
		budget = budgets[0]
	}
	started := time.Now()
	accountWait := func() {
		if budget != nil {
			budget.waited += time.Since(started)
		}
	}
	key := rateKey(cfg)
	announced := false
	lastKind := ""
	clear := func() {
		if announced && emit != nil {
			emit(EventQueue, QueuePayload{Id: id})
		}
	}
	for {
		wait, ok, kind := aiRateLimiter.tryAcquire(key, cfg.RPMLimit)
		if ok {
			accountWait()
			clear()
			return nil
		}
		base := time.Duration(0)
		if budget != nil {
			base = budget.waited
		}
		if rateQueueTotalLimit > 0 && base+time.Since(started) >= rateQueueTotalLimit {
			accountWait()
			clear()
			return fmt.Errorf("排队等待限流超过 %d 分钟（%s），请求未发送，请稍后重试", int(rateQueueTotalLimit/time.Minute), kind)
		}
		if wait < rateQueuePoll {
			wait = rateQueuePoll
		}
		// 排队原因会变：429 冻结到期后可能仍卡在 RPM 窗口里。kind 一变就重发，
		// 否则用户会一直看到「配额用尽」直到请求被放行。
		if !announced || kind != lastKind {
			announced = true
			lastKind = kind
			if emit != nil {
				reason := "本地限流排队"
				if kind == RateLimitKindFrozen {
					reason = "服务商配额已用尽"
				}
				emit(EventQueue, QueuePayload{
					Id:     id,
					WaitMs: int(wait.Milliseconds()),
					Reason: reason,
					Kind:   kind,
				})
			}
		}
		step := wait
		if step > time.Second {
			step = time.Second
		}
		select {
		case <-ctx.Done():
			accountWait()
			clear()
			return ctx.Err()
		case <-time.After(step):
			if touch != nil {
				touch()
			}
		}
	}
}
