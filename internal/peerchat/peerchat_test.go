package peerchat

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fake func(context.Context, Prompt, func(string) error) error

func (f fake) Stream(ctx context.Context, p Prompt, d func(string) error) error { return f(ctx, p, d) }
func instant(_ context.Context, _ Prompt, d func(string) error) error {
	return d("@其他人 @全体成员")
}
func fresh(t *testing.T, p Provider) (*Hub, Room) {
	t.Helper()
	dir := t.TempDir()
	h := New(Deps{Root: func() string { return dir }, Provider: p, Notify: func(string) {}})
	t.Cleanup(func() { Close(h) })
	r, err := h.PeerRoomCreate("demo", []string{"青禾", "青禾", "白露", "松墨"})
	if err != nil {
		t.Fatal(err)
	}
	return h, r
}
func get(t *testing.T, h *Hub, r Room, rev int64) Snapshot {
	t.Helper()
	s, err := h.PeerSnapshot(r.ID, rev)
	if err != nil {
		t.Fatal(err)
	}
	return s
}
func await(t *testing.T, h *Hub, r Room) Snapshot {
	t.Helper()
	end := time.Now().Add(6 * time.Second)
	for time.Now().Before(end) {
		s := get(t, h, r, 0)
		busy := false
		for _, m := range s.Messages {
			if m.Status == "queued" || m.Status == "streaming" {
				busy = true
			}
		}
		if !busy {
			return s
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatal("timeout")
	return Snapshot{}
}
func TestFiftyTurns(t *testing.T) {
	var calls atomic.Int32
	h, r := fresh(t, fake(func(c context.Context, p Prompt, d func(string) error) error {
		calls.Add(1)
		if p.Input > 2600 {
			t.Errorf("unbounded context %d", p.Input)
		}
		return instant(c, p, d)
	}))
	for i := 0; i < 50; i++ {
		send := Send{Room: r.ID, Text: strings.Repeat("x", 80), Mode: "auto", ClientID: fmt.Sprint(i)}
		rc, e := h.PeerSend(send)
		if e != nil || len(rc.Targets) != 1 || rc.Targets[0] != r.Members[i%4].ID {
			t.Fatalf("routing %v %v", rc, e)
		}
	}
	s := await(t, h, r)
	if calls.Load() != 50 || s.Usage.Calls != 50 || s.Usage.Held != 0 || s.Usage.Input > 130000 || len(s.Messages) != 100 {
		t.Fatalf("%d %+v", calls.Load(), s.Usage)
	}
	t.Logf("4 peers × 50 ordinary turns, simulated usage: %+v", s.Usage)
}
func TestExplicitMentionsShareQuotes(t *testing.T) {
	h, r := fresh(t, fake(instant))
	first, e := h.PeerSend(Send{Room: r.ID, ClientID: "first", Text: "@全体成员", Mode: "share"})
	if e != nil || len(first.Targets) != 0 {
		t.Fatal(first, e)
	}
	prior := get(t, h, r, 0)
	if prior.Usage.Calls != 0 {
		t.Fatal(prior)
	}
	send := Send{Room: r.ID, ClientID: "second", Text: "mail @other", Mode: "selected", Mentions: []string{r.Members[1].ID, r.Members[1].ID}, ReplyTo: first.ID}
	second, e := h.PeerSend(send)
	if e != nil || len(second.Targets) != 1 || second.Targets[0] != r.Members[1].ID {
		t.Fatal(second, e)
	}
	s := await(t, h, r)
	send.Mentions = []string{r.Members[2].ID}
	if _, e = h.PeerSend(send); e == nil {
		t.Fatal("different payload reused key")
	}
	send.ClientID = "third"
	send.ReplyTo = s.Messages[2].ID
	if _, e = h.PeerSend(send); e != nil {
		t.Fatal(e)
	}
	s = await(t, h, r)
	if s.Usage.Calls != 2 || s.Messages[4].MemberID != r.Members[2].ID {
		t.Fatal("quote must not add a call")
	}
	if len(get(t, h, r, prior.Revision).Messages) != 4 || len(get(t, h, r, s.Revision).Messages) != 0 {
		t.Fatal("broken replay")
	}
	send.ClientID = "bad"
	send.Mentions = []string{"unknown"}
	if _, e = h.PeerSend(send); e == nil {
		t.Fatal("unknown mention")
	}
	r2, e := h.PeerRoomCreate("other", []string{"甲", "乙"})
	if e != nil {
		t.Fatal(e)
	}
	send.Room = r2.ID
	send.Mode = "auto"
	send.Mentions = nil
	if _, e = h.PeerSend(send); e == nil {
		t.Fatal("cross-room quote accepted")
	}
}
func TestDoubleSubmitAndReopen(t *testing.T) {
	h, r := fresh(t, fake(instant))
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := h.PeerSend(Send{Room: r.ID, Text: "hello", Mode: "all", ClientID: "same"})
			if err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	s := await(t, h, r)
	if s.Usage.Calls != 4 || len(s.Messages) != 5 {
		t.Fatal("not idempotent", s.Usage)
	}
	Close(h)
	next := New(h.deps)
	defer Close(next)
	if x := get(t, next, r, 0); x.Usage != s.Usage || len(x.Messages) != 5 {
		t.Fatal("reopen")
	}
}
func TestStopOneNoCollateral(t *testing.T) {
	ready := make(chan string, 5)
	release := make(chan bool)
	h, r := fresh(t, fake(func(ctx context.Context, p Prompt, d func(string) error) error {
		if err := d("partial"); err != nil {
			return err
		}
		ready <- p.Member.ID
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-release:
			return d(" done")
		}
	}))
	if _, e := h.PeerSend(Send{Room: r.ID, ClientID: "x", Mode: "all", Text: "independent"}); e != nil {
		t.Fatal(e)
	}
	take := func() {
		t.Helper()
		select {
		case <-ready:
		case <-time.After(4 * time.Second):
			t.Fatal("no worker")
		}
	}
	take()
	take()
	s := get(t, h, r, 0)
	if s.Usage.Calls != 2 || s.Usage.Held == 0 {
		t.Fatal(s.Usage)
	}
	if e := h.PeerStop(r.ID, s.Messages[1].ID); e != nil {
		t.Fatal(e)
	}
	take()
	close(release)
	final := await(t, h, r)
	if final.Messages[1].Status != "cancelled" || final.Messages[1].Text != "partial" {
		t.Fatal("cancellation fence")
	}
	for _, m := range final.Messages[2:] {
		if m.Status != "done" || m.Text != "partial done" {
			t.Fatal(m)
		}
	}
	if final.Usage.Calls != 4 || final.Usage.Held == 0 {
		t.Fatal("unknown cancellation cost not reserved")
	}
}
func TestBudgetAndError(t *testing.T) {
	h, r := fresh(t, fake(func(context.Context, Prompt, func(string) error) error { return errors.New("provider unavailable") }))
	r8, e := h.PeerRoomCreate("full", []string{"甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"})
	if e != nil {
		t.Fatal(e)
	}
	if _, err := h.PeerSend(Send{Room: r8.ID, ClientID: "a", Mode: "all", Text: strings.Repeat("a", 1800)}); err == nil {
		t.Fatal("root limit")
	}
	if len(get(t, h, r8, 0).Messages) != 0 {
		t.Fatal("partial commit")
	}
	send := Send{Room: r.ID, ClientID: "x", Mode: "auto", Text: "hello"}
	if _, e := h.PeerSend(send); e != nil {
		t.Fatal(e)
	}
	s := await(t, h, r)
	if s.Usage.Calls != 1 || s.Usage.Held == 0 || s.Messages[1].Status != "failed" {
		t.Fatal(s)
	}
	h.mu.Lock()
	_, e = h.db.Exec("UPDATE messages SET held=? WHERE id=?", DailyCap-10, s.Messages[1].ID)
	h.mu.Unlock()
	if e != nil {
		t.Fatal(e)
	}
	send.ClientID = "y"
	if _, e = h.PeerSend(send); e == nil {
		t.Fatal("daily limit")
	}
}
