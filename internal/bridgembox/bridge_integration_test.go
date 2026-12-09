// bridge_integration_test.go：端到端集成——真实 ResourceWatcher + 两个「窗口」共享同一信箱。
//
// 与 mailbox_test.go 的分工：那些是纯契约单测（假 watcher），这里要证明三件只有真目录 + 真监听
// 才能证明的事：① 外部写入能唤醒消费者；② 两个窗口各自持监听时，只有持有该会话的一方认领；
// ③ 认领 → 回执 → 消息文件消失这条链路在真实目录上成立。
package bridgembox

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"datalens/internal/watch"
)

func TestIntegrationWatcherWakesConsumer(t *testing.T) {
	if !watch.Supported() {
		t.Skip("当前平台没有目录监听实现")
	}
	root := t.TempDir()
	woke := make(chan string, 8)
	rw := watch.NewResourceWatcher(watch.Deps{Logf: func(string, string, ...any) {}})
	rw.OnEvent = func(kind, key string, paths []string, overflow bool) {
		if kind != Kind {
			return
		}
		select {
		case woke <- key:
		default:
		}
	}

	s := New(Config{Root: root, Watcher: rw, SweepMs: 0})
	if err := s.SetEnabled(true, "w1"); err != nil {
		t.Fatalf("启用: %v", err)
	}
	defer func() { _ = s.SetEnabled(false, "w1") }()

	if err := s.Deliver("s-b", Message{ID: "msg-e2e", From: "harness:e2e", Content: "hello"}); err != nil {
		t.Fatalf("投递: %v", err)
	}

	select {
	case key := <-woke:
		if key != "inbox" {
			t.Fatalf("唤醒事件 key = %q，期望 inbox", key)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("外部写入没有唤醒消费者（watcher 未上报 bridge-mailbox）")
	}

	// 错窗：A 不持有 s-b，必须不认领、不 ack、不删。
	if msgs, err := s.Take([]string{"s-a"}); err != nil || len(msgs) != 0 {
		t.Fatalf("错窗认领了消息: %v, %v", msgs, err)
	}
	if _, err := os.Stat(filepath.Join(s.cadtDir(), "s-b", "msg-e2e.json")); err != nil {
		t.Fatalf("错窗把消息删了: %v", err)
	}
	if _, err := os.Stat(filepath.Join(s.outboxDir(), "msg-e2e.ack")); err == nil {
		t.Fatal("错窗不该写 ack")
	}

	// 正窗：认领 + 回执 + 文件消失。
	msgs, err := s.Take([]string{"s-b"})
	if err != nil || len(msgs) != 1 || msgs[0].ID != "msg-e2e" {
		t.Fatalf("正窗认领失败: %v, %v", msgs, err)
	}
	if err := s.Ack("msg-e2e", StatusOK); err != nil {
		t.Fatalf("回执: %v", err)
	}
	rec := readAckRecord(t, s, "msg-e2e")
	if rec.Status != StatusOK {
		t.Fatalf("回执状态 = %q", rec.Status)
	}
	if _, err := os.Stat(filepath.Join(s.cadtDir(), "s-b", "msg-e2e.json")); !os.IsNotExist(err) {
		t.Fatalf("回执后消息文件应消失，实际 err=%v", err)
	}
}

func TestIntegrationTwoWindowsShareMailbox(t *testing.T) {
	root := t.TempDir()
	s1 := New(Config{Root: root, SweepMs: 0})
	s2 := New(Config{Root: root, SweepMs: 0})
	if err := s1.SetEnabled(true, "w1"); err != nil {
		t.Fatalf("w1: %v", err)
	}
	if err := s2.SetEnabled(true, "w2"); err != nil {
		t.Fatalf("w2: %v", err)
	}
	defer func() { _ = s1.SetEnabled(false, "w1") }()
	defer func() { _ = s2.SetEnabled(false, "w2") }()

	// s1 投递（模拟适配器写入），两个窗口共用同一目录。
	if err := s1.Deliver("s-b", Message{ID: "msg-two", From: "harness:e2e", Content: "for b"}); err != nil {
		t.Fatalf("投递: %v", err)
	}
	if msgs, _ := s1.Take([]string{"s-a"}); len(msgs) != 0 {
		t.Fatalf("窗口 A 吞了发给 B 的消息: %v", msgs)
	}
	msgs, err := s2.Take([]string{"s-b"})
	if err != nil || len(msgs) != 1 {
		t.Fatalf("窗口 B 应认领: %v, %v", msgs, err)
	}
	// 同一消息不能被第二个消费者再认领（O_EXCL claim 跨实例同样成立）。
	if again, _ := s1.Take([]string{"s-a", "s-b"}); len(again) != 0 {
		t.Fatalf("已认领的消息被重复返回: %v", again)
	}
	if err := s2.Ack("msg-two", StatusOK); err != nil {
		t.Fatalf("回执: %v", err)
	}
	if rec := readAckRecord(t, s1, "msg-two"); rec.Status != StatusOK {
		t.Fatalf("窗口 A 应读到 B 写的回执，实际 %q", rec.Status)
	}
}

func readAckRecord(t *testing.T, s *Service, id string) ackRecord {
	t.Helper()
	var rec ackRecord
	if err := readJSON(filepath.Join(s.outboxDir(), id+".ack"), &rec); err != nil {
		t.Fatalf("读回执: %v", err)
	}
	return rec
}
