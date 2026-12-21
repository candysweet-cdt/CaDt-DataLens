package windowreg

import (
	"testing"
	"testing/synctest"
	"time"
)

func TestReuseRequestsIsolation(t *testing.T) {
	var r ReuseRequests
	if !r.Request(func(id string) { r.Resolve(id, "ok"); r.Resolve(id, "mismatch") }) {
		t.Fatal("synchronous ack lost")
	}
	if r.Request(func(id string) { r.Resolve(id, "mismatch"); r.Resolve(id, "ok") }) {
		t.Fatal("duplicate replaced original")
	}
	ids := make(chan string, 2)
	results := make(chan string, 2)
	for range 2 {
		go func() {
			var mine string
			ok := r.Request(func(id string) { mine = id; ids <- id })
			if ok {
				results <- mine
			} else {
				results <- ""
			}
		}()
	}
	a, b := <-ids, <-ids
	if a == b {
		t.Fatal("id reused")
	}
	r.Resolve("unknown", "ok")
	r.Resolve(b, "ok")
	r.Resolve(a, "mismatch")
	x, y := <-results, <-results
	if !((x == b && y == "") || (x == "" && y == b)) {
		t.Fatalf("misrouted %q %q", x, y)
	}
}

func TestAcknowledgementDeadlines(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var r ReuseRequests
		var old string
		start := time.Now()
		if r.Request(func(id string) { old = id }) || time.Since(start) != 2500*time.Millisecond {
			t.Fatal("reuse budget")
		}
		if _, ok := r.pending.Load(old); ok {
			t.Fatal("timeout leaked waiter")
		}
		if r.Request(func(id string) { r.Resolve(old, "ok"); r.Resolve(id, "mismatch") }) {
			t.Fatal("late ack reused")
		}
		var q GracefulQuit
		round, ok := q.Begin([]GracefulQuitTarget{{Name: "main", Key: "k-main"}, {Name: "memo", Key: "k-memo"}})
		if !ok || round == "" {
			t.Fatal("first quit rejected")
		}
		if !q.Ack(round, "main", "k-main") {
			t.Fatal("valid ack rejected")
		}
		if q.Ack(round, "foreign", "k-foreign") || q.Ack(round, "main", "k-main") {
			t.Fatal("foreign or duplicate ack accepted")
		}
		start = time.Now()
		if q.Wait() {
			t.Fatal("incomplete quit reported success")
		}
		if time.Since(start) != 6*time.Second {
			t.Fatal("quit did not time out after 6s")
		}
		if q.Ack(round, "memo", "k-memo") {
			t.Fatal("late ack after timeout accepted")
		}
		next, ok := q.Begin(nil)
		if !ok || !q.WaitFor(time.Second) || next == round {
			t.Fatal("retry after ack timeout was not allowed")
		}
	})
}

func TestGracefulQuitTimeoutCancelsExitAndLateAckDoesNotAuthorizeRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var q GracefulQuit
		targets := []GracefulQuitTarget{{Name: "main", Key: "k-main"}, {Name: "memo", Key: "k-memo"}}
		round1, ok := q.Begin(targets)
		if !ok {
			t.Fatal("could not begin first quit")
		}
		if !q.Ack(round1, "main", "k-main") {
			t.Fatal("main ack rejected")
		}
		if q.WaitFor(6 * time.Second) {
			t.Fatal("incomplete first quit reported success")
		}
		// The lane must be reusable; a late ack from the timed-out round must not satisfy the retry.
		round2, ok := q.Begin(targets)
		if !ok || round2 == round1 {
			t.Fatal("retry quit blocked or reused round id")
		}
		if q.Ack(round1, "memo", "k-memo") {
			t.Fatal("late ack from timed-out round satisfied retry")
		}
		if !q.Ack(round2, "main", "k-main") {
			t.Fatal("retry main ack rejected")
		}
		if q.WaitFor(0) {
			t.Fatal("partial ack of retry authorized exit")
		}
		round3, ok := q.Begin([]GracefulQuitTarget{{Name: "main", Key: "k-main"}})
		if !ok || round3 == round2 {
			t.Fatal("third quit blocked or reused round id")
		}
		if !q.Ack(round3, "main", "k-main") || !q.WaitFor(time.Second) {
			t.Fatal("fresh retry ack did not complete")
		}
	})
}

func TestGracefulQuitBindsRealWindowInstanceAndHiddenReuse(t *testing.T) {
	var q GracefulQuit
	round1, ok := q.Begin([]GracefulQuitTarget{{Name: "settings", Key: "hidden-instance"}})
	if !ok {
		t.Fatal("begin failed")
	}
	// 同名窗关闭重开：不同实例键不能借用本轮回执。
	if q.Ack(round1, "settings", "reopened-instance") {
		t.Fatal("reopened same-name instance accepted old round ack")
	}
	// 隐藏复用保持同一实例键，仍可确认。
	if !q.Ack(round1, "settings", "hidden-instance") {
		t.Fatal("hidden reuse instance ack rejected")
	}
	if !q.WaitFor(time.Second) {
		t.Fatal("valid instance ack did not complete")
	}
	// 重复/旧轮次回执全部拒绝。
	if q.Ack(round1, "settings", "hidden-instance") {
		t.Fatal("duplicate ack accepted after completion")
	}
	if !q.Reset(round1) || q.CurrentRound() != "" || q.Reset(round1) {
		t.Fatal("completed round was not releasable exactly once")
	}
	round2, ok := q.Begin([]GracefulQuitTarget{{Name: "settings", Key: "reopened-instance"}})
	if !ok {
		t.Fatal("second round blocked")
	}
	if q.Ack(round1, "settings", "hidden-instance") || q.Ack(round2, "settings", "hidden-instance") {
		t.Fatal("old round or old instance ack accepted in new round")
	}
	if q.CurrentRound() != round2 {
		t.Fatalf("current round = %q, want %q", q.CurrentRound(), round2)
	}
	if !q.Reset(round2) || q.CurrentRound() != "" || q.Reset(round2) {
		t.Fatal("reset did not end the matching round exactly once")
	}
	if _, ok := q.Begin([]GracefulQuitTarget{{Name: "settings", Key: "reopened-instance"}}); !ok {
		t.Fatal("round not reusable after reset")
	}
}

func TestGracefulQuitConcurrent(t *testing.T) {
	var q GracefulQuit
	started := make(chan bool, 8)
	for range 8 {
		go func() {
			_, ok := q.Begin([]GracefulQuitTarget{{Name: "main", Key: "k-main"}, {Name: "memo", Key: "k-memo"}, {Name: "main", Key: "k-main-dup"}})
			started <- ok
		}()
	}
	winners := 0
	for range 8 {
		if <-started {
			winners++
		}
	}
	if winners != 1 {
		t.Fatalf("won %d times", winners)
	}
	round := q.CurrentRound()
	if !q.Ack(round, "memo", "k-memo") || q.Ack(round, "other", "k-other") {
		t.Fatal("memo ack / foreign ack mismatch")
	}
	select {
	case <-q.done:
		t.Fatal("premature completion")
	default:
	}
	if !q.Ack(round, "main", "k-main") {
		t.Fatal("first main instance ack rejected")
	}
	if q.Ack(round, "main", "k-main-dup") {
		t.Fatal("duplicate name with another instance key accepted")
	}
	if !q.wait(time.Second) {
		t.Fatal("final ack lost")
	}
	var empty GracefulQuit
	emptyRound, ok := empty.Begin(nil)
	if !ok || emptyRound == "" || !empty.wait(time.Second) {
		t.Fatal("no-window shutdown")
	}
}
