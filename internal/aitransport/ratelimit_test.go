package aitransport

// 本地限流器测试：RPM 滑动窗口、429 冻结回灌、排队可被 ctx 打断、排队事件。

import (
	"context"
	"strings"
	"testing"
	"time"
)

func testCfg(rpm int) Config {
	return Config{BaseURL: "https://rate.test/v1", Model: "test-model", RPMLimit: rpm}
}

func TestRateLimiterRPMWindow(t *testing.T) {
	resetRateLimiter()
	cfg := testCfg(2)
	key := rateKey(cfg)
	for i := 0; i < 2; i++ {
		if wait, ok, _ := aiRateLimiter.tryAcquire(key, cfg.RPMLimit); !ok {
			t.Fatalf("第 %d 次应放行，却要求等 %v", i+1, wait)
		}
	}
	wait, ok, kind := aiRateLimiter.tryAcquire(key, cfg.RPMLimit)
	if ok {
		t.Fatal("超过 RPM 上限仍放行")
	}
	if wait <= 0 || wait > rateWindow {
		t.Fatalf("等待时长应落在 (0, 1min]，实际 %v", wait)
	}
	if kind != RateLimitKindRPM {
		t.Fatalf("窗口满时应报 rpm 原因，实际 %q", kind)
	}
}

// 冻结期的排队原因必须是 frozen：前端据此显示「配额已用尽」而不是「RPM 限流」。
func TestFreezeReasonIsFrozen(t *testing.T) {
	resetRateLimiter()
	cfg := testCfg(60)
	key := rateKey(cfg)
	aiRateLimiter.freezeUntil(key, time.Now().Add(time.Hour))
	wait, ok, kind := aiRateLimiter.tryAcquire(key, cfg.RPMLimit)
	if ok {
		t.Fatal("冻结期内不该放行")
	}
	if wait < time.Minute {
		t.Fatalf("冻结等待应接近一小时，实际 %v", wait)
	}
	if kind != RateLimitKindFrozen {
		t.Fatalf("冻结期应报 frozen 原因，实际 %q", kind)
	}
}

func TestRateLimiterUnlimitedTracksNothing(t *testing.T) {
	resetRateLimiter()
	cfg := testCfg(0)
	key := rateKey(cfg)
	for i := 0; i < 50; i++ {
		if _, ok, _ := aiRateLimiter.tryAcquire(key, cfg.RPMLimit); !ok {
			t.Fatal("不限速时应始终放行")
		}
	}
	if gate := aiRateLimiter.gates[key]; gate != nil && len(gate.stamps) != 0 {
		t.Fatalf("不限速时不该记账，实际记了 %d 条", len(gate.stamps))
	}
}

func TestRateLimiterKeyIsolatesModels(t *testing.T) {
	resetRateLimiter()
	a := testCfg(1)
	b := Config{BaseURL: "https://rate.test/v1", Model: "other-model", RPMLimit: 1}
	if _, ok, _ := aiRateLimiter.tryAcquire(rateKey(a), a.RPMLimit); !ok {
		t.Fatal("模型 A 首次应放行")
	}
	// 模型 A 已占满，不能影响模型 B
	if _, ok, _ := aiRateLimiter.tryAcquire(rateKey(b), b.RPMLimit); !ok {
		t.Fatal("不同模型应各算一份配额")
	}
}

func TestRateLimiterKeyNormalizesBaseURL(t *testing.T) {
	x := Config{BaseURL: "https://Rate.Test/v1/", Model: "m"}
	y := Config{BaseURL: "https://rate.test/v1", Model: "m"}
	if rateKey(x) != rateKey(y) {
		t.Fatalf("尾斜杠/大小写差异不应拆成两份配额：%q vs %q", rateKey(x), rateKey(y))
	}
}

// 账号分组轮换（ai-api-key-rotation.md §3.3）：同 URL 同模型的两个成员各算一份配额。
func TestRateLimiterKeyIsolatesAccounts(t *testing.T) {
	resetRateLimiter()
	a := Config{BaseURL: "https://rate.test/v1", Model: "m", AccountID: "acct-a", RPMLimit: 1}
	b := Config{BaseURL: "https://rate.test/v1", Model: "m", AccountID: "acct-b", RPMLimit: 1}
	if rateKey(a) == rateKey(b) {
		t.Fatalf("不同成员不应共享同一个分桶：%q", rateKey(a))
	}
	if _, ok, _ := aiRateLimiter.tryAcquire(rateKey(a), a.RPMLimit); !ok {
		t.Fatal("成员 A 首次应放行")
	}
	// 成员 A 已占满，不能影响成员 B
	if _, ok, _ := aiRateLimiter.tryAcquire(rateKey(b), b.RPMLimit); !ok {
		t.Fatal("不同成员应各算一份配额")
	}
}

// 一个成员被 429 冻结，另一个成员继续放行（冻结按成员独立）。
func TestFreezeIsolatesAccounts(t *testing.T) {
	resetRateLimiter()
	a := Config{BaseURL: "https://rate.test/v1", Model: "m", AccountID: "acct-a"}
	b := Config{BaseURL: "https://rate.test/v1", Model: "m", AccountID: "acct-b"}
	aiRateLimiter.freezeUntil(rateKey(a), time.Now().Add(time.Hour))
	if _, ok, _ := aiRateLimiter.tryAcquire(rateKey(a), 0); ok {
		t.Fatal("被冻结的成员 A 不该放行")
	}
	if _, ok, _ := aiRateLimiter.tryAcquire(rateKey(b), 0); !ok {
		t.Fatal("成员 A 被冻结不应连坐成员 B")
	}
}

// 无组单账号（accountId 为空）共享同一个桶——与分组上线前口径一致。
func TestRateKeyEmptyAccountSharesBucket(t *testing.T) {
	x := Config{BaseURL: "https://rate.test/v1", Model: "m"}
	y := Config{BaseURL: "https://rate.test/v1", Model: "m", AccountID: "  "}
	if rateKey(x) != rateKey(y) {
		t.Fatalf("空 accountId（含空白）应退回同一分桶：%q vs %q", rateKey(x), rateKey(y))
	}
}

// 401/403 必须冒泡（不重试）：前端分组的成员切换依赖这个语义——
// 收到 401 标记成员失效、换下一成员重发；若 Go 侧重试就会拿同一个失效 key 白撞。
func TestAuthStatusCodesBubbleUp(t *testing.T) {
	if aiRetryableStatus(401) {
		t.Fatal("401 不该重试，必须冒泡给前端切换成员")
	}
	if aiRetryableStatus(403) {
		t.Fatal("403 不该重试，必须冒泡给前端切换成员")
	}
	if !aiRetryableStatus(429) || !aiRetryableStatus(500) {
		t.Fatal("429/5xx 仍应可重试（回归守卫）")
	}
}

func TestFreezeBlocksUntilExpiry(t *testing.T) {
	resetRateLimiter()
	cfg := testCfg(60)
	key := rateKey(cfg)
	aiRateLimiter.freezeUntil(key, time.Now().Add(120*time.Millisecond))
	if _, ok, _ := aiRateLimiter.tryAcquire(key, cfg.RPMLimit); ok {
		t.Fatal("冻结期内不该放行")
	}
	time.Sleep(150 * time.Millisecond)
	if _, ok, _ := aiRateLimiter.tryAcquire(key, cfg.RPMLimit); !ok {
		t.Fatal("冻结到期后应放行")
	}
}

func TestFreezeOnlyExtends(t *testing.T) {
	resetRateLimiter()
	key := "https://rate.test/v1|m"
	later := time.Now().Add(time.Hour)
	aiRateLimiter.freezeUntil(key, later)
	aiRateLimiter.freezeUntil(key, time.Now().Add(time.Minute))
	// 第二次更短，不应把冻结时间提前（否则后续请求会提前撞墙）
	aiRateLimiter.mu.Lock()
	got := aiRateLimiter.gates[key].frozenUntil
	aiRateLimiter.mu.Unlock()
	if !got.Equal(later) {
		t.Fatalf("冻结时间被缩短：期望 %v，实际 %v", later, got)
	}
}

func TestAcquireSlotRespectsContext(t *testing.T) {
	resetRateLimiter()
	cfg := testCfg(1)
	key := rateKey(cfg)
	if _, ok, _ := aiRateLimiter.tryAcquire(key, cfg.RPMLimit); !ok {
		t.Fatal("占位请求应放行")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	start := time.Now()
	err := acquireSlot(ctx, cfg, "id-ctx", func(string, any) {}, func() {})
	if err == nil {
		t.Fatal("排队中 ctx 取消应返回错误")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("取消响应太慢：%v", elapsed)
	}
}

func TestAcquireSlotEmitsQueueEvent(t *testing.T) {
	resetRateLimiter()
	cfg := testCfg(1)
	key := rateKey(cfg)
	if _, ok, _ := aiRateLimiter.tryAcquire(key, cfg.RPMLimit); !ok {
		t.Fatal("占位请求应放行")
	}
	var got []QueuePayload
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	_ = acquireSlot(ctx, cfg, "id-q", func(event string, payload any) {
		if event != EventQueue {
			return
		}
		if p, ok := payload.(QueuePayload); ok {
			got = append(got, p)
		}
	}, func() {})
	if len(got) == 0 {
		t.Fatal("排队时应发出 ai-queue 事件，否则用户看到的是纯空转")
	}
	if got[0].Id != "id-q" || got[0].WaitMs <= 0 {
		t.Fatalf("排队事件内容不对：%+v", got[0])
	}
}

func TestAcquireSlotGivesUpAfterTotalQueueLimit(t *testing.T) {
	resetRateLimiter()
	oldLimit := rateQueueTotalLimit
	rateQueueTotalLimit = 120 * time.Millisecond
	defer func() { rateQueueTotalLimit = oldLimit }()
	cfg := testCfg(1)
	key := rateKey(cfg)
	aiRateLimiter.freezeUntil(key, time.Now().Add(time.Hour))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	err := acquireSlot(ctx, cfg, "id-total", func(string, any) {}, func() {})
	if err == nil || !strings.Contains(err.Error(), "排队等待限流超过") {
		t.Fatalf("超过累计排队上限应返回明确错误，实际：%v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("排队上限响应过慢：%v", elapsed)
	}
}

func TestAcquireSlotSharesQueueBudgetAcrossRetries(t *testing.T) {
	resetRateLimiter()
	oldLimit := rateQueueTotalLimit
	rateQueueTotalLimit = 1200 * time.Millisecond
	defer func() { rateQueueTotalLimit = oldLimit }()
	cfg := testCfg(1)
	aiRateLimiter.freezeUntil(rateKey(cfg), time.Now().Add(time.Hour))
	budget := &queueBudget{waited: 900 * time.Millisecond}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	err := acquireSlot(ctx, cfg, "id-budget", func(string, any) {}, func() {}, budget)
	if err == nil || !strings.Contains(err.Error(), "排队等待限流超过") {
		t.Fatalf("跨重试累计预算超额应失败，实际：%v", err)
	}
	if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
		t.Fatalf("应复用已消耗预算而非重新等满一轮，实际 %v", elapsed)
	}
	if budget.waited < 1900*time.Millisecond {
		t.Fatalf("预算应累计本次等待，实际 %v", budget.waited)
	}
}

func TestAcquireSlotPassesThroughWhenUnconfigured(t *testing.T) {
	resetRateLimiter()
	cfg := testCfg(0)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	start := time.Now()
	if err := acquireSlot(ctx, cfg, "id-fast", func(string, any) {}, func() {}); err != nil {
		t.Fatalf("未配置限速时不应报错：%v", err)
	}
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("未配置限速时不应有可感知延迟，实际 %v", elapsed)
	}
}
