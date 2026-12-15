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
		if !q.Begin([]string{"main", "memo"}) {
			t.Fatal("first quit rejected")
		}
		q.Ack("main")
		q.Ack("foreign")
		q.Ack("main")
		start = time.Now()
		q.Wait()
		if time.Since(start) != 6*time.Second {
			t.Fatal("quit did not time out after 6s")
		}
		q.Ack("memo")
		if q.Begin(nil) {
			t.Fatal("second shutdown after timeout")
		}
	})
}

func TestGracefulQuitConcurrent(t *testing.T) {
	var q GracefulQuit
	q.Ack("main")
	started := make(chan bool, 8)
	for range 8 {
		go func() { started <- q.Begin([]string{"main", "memo", "main"}) }()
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
	q.Ack("memo")
	q.Ack("other")
	select {
	case <-q.done:
		t.Fatal("premature completion")
	default:
	}
	q.Ack("main")
	q.Ack("main")
	if !q.wait(time.Second) {
		t.Fatal("final ack lost")
	}
	var empty GracefulQuit
	if !empty.Begin(nil) || !empty.wait(time.Second) {
		t.Fatal("no-window shutdown")
	}
}
