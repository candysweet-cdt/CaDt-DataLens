// bridgembox_test.go：契约语义单测。覆盖方案 §5.3 / §5.4 的每条判定与 P0 结论的落地。
package bridgembox

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type fakeWatcher struct {
	mu       sync.Mutex
	watching map[string]string
	calls    int
}

func (f *fakeWatcher) Watch(owner, kind, key, dir string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.watching == nil {
		f.watching = map[string]string{}
	}
	f.calls++
	f.watching[owner+"|"+kind+"|"+key] = dir
	return nil
}

func (f *fakeWatcher) Unwatch(owner, kind, key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	delete(f.watching, owner+"|"+kind+"|"+key)
}

func newTestService(t *testing.T, mutate func(*Config)) (*Service, func()) {
	t.Helper()
	cfg := Config{Root: t.TempDir(), MaxAgeMs: 60_000, SweepMs: 0}
	if mutate != nil {
		mutate(&cfg)
	}
	s := New(cfg)
	if err := s.SetEnabled(true, "w1"); err != nil {
		t.Fatalf("enable: %v", err)
	}
	return s, func() { _ = s.SetEnabled(false, "w1") }
}

func inboundPath(s *Service, sid, id string) string {
	return filepath.Join(s.cadtDir(), sid, id+".json")
}

func mustDeliver(t *testing.T, s *Service, sid, id, content string) {
	t.Helper()
	if err := s.Deliver(sid, Message{ID: id, From: "harness:test", Content: content}); err != nil {
		t.Fatalf("deliver: %v", err)
	}
}

func mustStat(t *testing.T, path string, want bool) {
	t.Helper()
	_, err := os.Stat(path)
	got := err == nil
	if got != want {
		t.Fatalf("%s 存在性 = %v，期望 %v（err=%v）", filepath.Base(path), got, want, err)
	}
}

func readAck(t *testing.T, s *Service, id string) ackRecord {
	t.Helper()
	var rec ackRecord
	if err := readJSON(filepath.Join(s.outboxDir(), id+".ack"), &rec); err != nil {
		t.Fatalf("读回执: %v", err)
	}
	return rec
}

func TestTakeDeliverAckHappyPath(t *testing.T) {
	s, stop := newTestService(t, nil)
	defer stop()
	mustDeliver(t, s, "s-a", "msg-1", "hello")

	msgs, err := s.Take([]string{"s-a"})
	if err != nil || len(msgs) != 1 {
		t.Fatalf("Take = %v, %v", msgs, err)
	}
	if msgs[0].Content != "hello" || msgs[0].To != "s-a" || msgs[0].Kind != "reference" {
		t.Fatalf("消息字段不对: %+v", msgs[0])
	}
	mustStat(t, inboundPath(s, "s-a", "msg-1"), true)
	mustStat(t, filepath.Join(s.claimsDir(), "msg-1.claim"), true)

	if err := s.Ack("msg-1", StatusOK); err != nil {
		t.Fatalf("ack: %v", err)
	}
	if got := readAck(t, s, "msg-1").Status; got != StatusOK {
		t.Fatalf("回执状态 = %q", got)
	}
	mustStat(t, inboundPath(s, "s-a", "msg-1"), false)
	mustStat(t, filepath.Join(s.claimsDir(), "msg-1.claim"), false)
}

func TestTakeSkipsUnownedSessions(t *testing.T) {
	s, stop := newTestService(t, nil)
	defer stop()
	mustDeliver(t, s, "s-b", "msg-b", "for b")

	msgs, err := s.Take([]string{"s-a"})
	if err != nil || len(msgs) != 0 {
		t.Fatalf("错窗不应认领：%v, %v", msgs, err)
	}
	mustStat(t, inboundPath(s, "s-b", "msg-b"), true)
	mustStat(t, filepath.Join(s.outboxDir(), "msg-b.ack"), false)

	if msgs, _ := s.Take(nil); len(msgs) != 0 {
		t.Fatalf("owned 为空不应认领，实际 %d 条", len(msgs))
	}
}

func TestExpiredMessageIsClaimedThenRejected(t *testing.T) {
	s, stop := newTestService(t, func(c *Config) { c.MaxAgeMs = 1000 })
	defer stop()
	stale := s.nowMs() - 5000
	if err := s.Deliver("s-a", Message{ID: "msg-old", From: "harness:test", TS: stale, Content: "stale"}); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	msgs, err := s.Take([]string{"s-a"})
	if err != nil || len(msgs) != 0 {
		t.Fatalf("过期消息不应返回：%v, %v", msgs, err)
	}
	if got := readAck(t, s, "msg-old").Status; got != StatusExpired {
		t.Fatalf("回执 = %q，期望 expired", got)
	}
	mustStat(t, inboundPath(s, "s-a", "msg-old"), false)
}

func TestExpiryMustNotStealClaimedMessage(t *testing.T) {
	s, stop := newTestService(t, func(c *Config) { c.MaxAgeMs = 1000 })
	defer stop()
	stale := s.nowMs() - 5000
	if err := s.Deliver("s-a", Message{ID: "msg-busy", From: "harness:test", TS: stale, Content: "x"}); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	ok, err := s.claim("msg-busy", "s-a")
	if err != nil || !ok {
		t.Fatalf("预置 claim: %v %v", ok, err)
	}
	if _, err := s.Take([]string{"s-a"}); err != nil {
		t.Fatalf("take: %v", err)
	}
	mustStat(t, inboundPath(s, "s-a", "msg-busy"), true)
	mustStat(t, filepath.Join(s.outboxDir(), "msg-busy.ack"), false)

	if err := s.Ack("msg-busy", StatusOK); err != nil {
		t.Fatalf("ack: %v", err)
	}
	mustStat(t, inboundPath(s, "s-a", "msg-busy"), false)
}

func TestAckWithoutClaimOnlyWritesReceipt(t *testing.T) {
	s, stop := newTestService(t, nil)
	defer stop()
	mustDeliver(t, s, "s-a", "msg-x", "x")
	if err := s.Ack("msg-x", StatusNotFound); err != nil {
		t.Fatalf("ack: %v", err)
	}
	mustStat(t, inboundPath(s, "s-a", "msg-x"), true)
	if got := readAck(t, s, "msg-x").Status; got != StatusNotFound {
		t.Fatalf("回执 = %q", got)
	}
	if err := s.Ack("msg-x", "bogus"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("未知状态应 ErrInvalid，实际 %v", err)
	}
}

func TestDuplicateDeliveryDoesNotOverwrite(t *testing.T) {
	s, stop := newTestService(t, nil)
	defer stop()
	mustDeliver(t, s, "s-a", "msg-d", "first")
	err := s.Deliver("s-a", Message{ID: "msg-d", From: "harness:test", Content: "second"})
	if !errors.Is(err, ErrDuplicate) {
		t.Fatalf("第二次投递应 ErrDuplicate，实际 %v", err)
	}
	b, _ := os.ReadFile(inboundPath(s, "s-a", "msg-d"))
	var m Message
	_ = json.Unmarshal(b, &m)
	if m.Content != "first" {
		t.Fatalf("内容被覆盖成 %q", m.Content)
	}
}

func TestValidationRejectsBadMessages(t *testing.T) {
	s, stop := newTestService(t, func(c *Config) { c.MaxBytes = 16 })
	defer stop()

	if err := s.Deliver("../evil", Message{ID: "m1"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("路径穿越应 ErrInvalid，实际 %v", err)
	}
	if err := s.Deliver("s-a", Message{ID: "bad/id"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("非法 id 应 ErrInvalid，实际 %v", err)
	}
	if err := s.Outbound("p", "0123456789abcdefg", "", ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("超长正文应 ErrInvalid，实际 %v", err)
	}

	// kind:'user' 在 v1 必须拒收（不是拒收整条消息，而是认领后 ack rejected）。
	if err := s.Deliver("s-a", Message{ID: "msg-u", From: "harness:test", Kind: "user", Content: "act"}); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	msgs, _ := s.Take([]string{"s-a"})
	if len(msgs) != 0 {
		t.Fatalf("kind=user 不应被返回：%v", msgs)
	}
	if got := readAck(t, s, "msg-u").Status; got != StatusRejected {
		t.Fatalf("回执 = %q，期望 rejected", got)
	}
}

func TestDisabledGatesEverything(t *testing.T) {
	s := New(Config{Root: t.TempDir()})
	if s.Enabled() {
		t.Fatal("默认应关闭")
	}
	if err := s.Deliver("s-a", Message{ID: "m"}); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Deliver 应 ErrDisabled，实际 %v", err)
	}
	if _, err := s.Take([]string{"s-a"}); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Take 应 ErrDisabled，实际 %v", err)
	}
	if err := s.Ack("m", StatusOK); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Ack 应 ErrDisabled，实际 %v", err)
	}
	if err := s.Outbound("p", "x", "", ""); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Outbound 应 ErrDisabled，实际 %v", err)
	}
}

func TestSetEnabledRegistersAndReleasesOwner(t *testing.T) {
	fw := &fakeWatcher{}
	s := New(Config{Root: t.TempDir(), SweepMs: 0, Watcher: fw})
	if err := s.SetEnabled(true, "w1"); err != nil {
		t.Fatalf("enable: %v", err)
	}
	if len(fw.watching) != 1 {
		t.Fatalf("应注册 1 条监听，实际 %d", len(fw.watching))
	}
	if err := s.SetEnabled(true, "w2"); err != nil {
		t.Fatalf("第二个窗口 enable: %v", err)
	}
	if err := s.SetEnabled(false, "w1"); err != nil {
		t.Fatalf("disable w1: %v", err)
	}
	if len(fw.watching) != 1 || !s.Enabled() {
		t.Fatalf("关掉一个窗口不应影响另一个：watches=%d enabled=%v", len(fw.watching), s.Enabled())
	}
	if err := s.SetEnabled(false, "w2"); err != nil {
		t.Fatalf("disable w2: %v", err)
	}
	if len(fw.watching) != 0 || s.Enabled() {
		t.Fatalf("全部关闭后应摘空：watches=%d enabled=%v", len(fw.watching), s.Enabled())
	}
}

func TestSweepEmitsWakeAndReclaimsStale(t *testing.T) {
	emitted := make(chan string, 8)
	s, stop := newTestService(t, func(c *Config) {
		c.MaxAgeMs = 1000
		c.SweepMs = 20
		c.Emit = func(kind, key string) { emitted <- kind + "|" + key }
	})
	defer stop()

	mustDeliver(t, s, "s-a", "msg-fresh", "fresh")
	select {
	case got := <-emitted:
		if got != Kind+"|sweep" {
			t.Fatalf("唤醒事件 = %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("周期扫描没有广播唤醒事件")
	}
	mustStat(t, inboundPath(s, "s-a", "msg-fresh"), true)

	stale := s.nowMs() - 10_000
	if err := s.Deliver("s-a", Message{ID: "msg-stale", From: "harness:test", TS: stale, Content: "s"}); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(inboundPath(s, "s-a", "msg-stale")); errors.Is(err, os.ErrNotExist) {
			if got := readAck(t, s, "msg-stale").Status; got != StatusExpired {
				t.Fatalf("回执 = %q，期望 expired", got)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("周期扫描没有回收过期消息")
}

func TestConcurrentTakeClaimsExactlyOnce(t *testing.T) {
	s, stop := newTestService(t, nil)
	defer stop()
	mustDeliver(t, s, "s-a", "msg-race", "x")

	var wg sync.WaitGroup
	var mu sync.Mutex
	total := 0
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			msgs, err := s.Take([]string{"s-a"})
			if err != nil {
				return
			}
			mu.Lock()
			total += len(msgs)
			mu.Unlock()
		}()
	}
	wg.Wait()
	if total != 1 {
		t.Fatalf("同一消息被认领 %d 次，应恰好 1 次", total)
	}
}

func TestSweepIntervalIsClampedToHalfTTL(t *testing.T) {
	s := New(Config{Root: t.TempDir(), MaxAgeMs: 1000, SweepMs: 60_000})
	if s.cfg.SweepMs != 500 {
		t.Fatalf("SweepMs 应被钳到 500，实际 %d", s.cfg.SweepMs)
	}
}

func TestOutboundCarriesFromSession(t *testing.T) {
	s, stop := newTestService(t, nil)
	defer stop()

	if err := s.Outbound("harness-dsh", "我这边需要一句确认", "", "s-a"); err != nil {
		t.Fatalf("outbound: %v", err)
	}
	items, err := os.ReadDir(filepath.Join(s.inboxDir(), "harness-dsh"))
	if err != nil || len(items) != 1 {
		t.Fatalf("出站目录应有一条消息: %v, %v", items, err)
	}
	var m Message
	if err := readJSON(filepath.Join(s.inboxDir(), "harness-dsh", items[0].Name()), &m); err != nil {
		t.Fatalf("读出站: %v", err)
	}
	if m.FromSession != "s-a" {
		t.Fatalf("fromSession 丢了：%+v", m)
	}
	if m.To != "harness-dsh" || m.From != "cadt" || m.Kind != "reference" {
		t.Fatalf("出站字段不对：%+v", m)
	}

	// 非法来源会话：路径分隔符等一律拒（适配器拿它当文件名 / 路由键）
	if err := s.Outbound("harness-dsh", "x", "", "s/a"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("非法 fromSession 应 ErrInvalid，实际 %v", err)
	}
	// 空 fromSession 仍允许（纯广播 / 测试）
	if err := s.Outbound("harness-dsh", "广播", "", ""); err != nil {
		t.Fatalf("空 fromSession 应允许: %v", err)
	}
}

func TestOutboundDeduplicatesDSHAutoReply(t *testing.T) {
	s, stop := newTestService(t, nil)
	defer stop()
	request := "msg-dsh-request-auto-0123456789abcdef0123456789abcdef"
	dir := filepath.Join(s.inboxDir(), "dsh-desktop")
	for _, content := range []string{"first", "duplicate"} {
		if err := s.Outbound("dsh-desktop", content, request, "s-a"); err != nil {
			t.Fatal(err)
		}
	}
	items, err := os.ReadDir(dir)
	if err != nil || len(items) != 1 {
		t.Fatalf("expected one reply, got %v, %v", items, err)
	}
	path := filepath.Join(dir, items[0].Name())
	var m Message
	if err := readJSON(path, &m); err != nil || m.Content != "first" || m.ReplyTo != request {
		t.Fatalf("reply changed: %+v, %v", m, err)
	}
	if err := s.writeAck(m.ID, "ok"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := s.Outbound("dsh-desktop", "after receipt", request, "s-a"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("acknowledged reply was queued again: %v", err)
	}
}
