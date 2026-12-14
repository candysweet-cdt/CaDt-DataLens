//go:build windows

package browser

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestBrowserTicketLifecycle(t *testing.T) {
	var q browserTickets
	now := time.Now()
	until := now.Add(time.Second)
	q.cancel("before-arrival")
	if q.begin("before-arrival", until) != nil {
		t.Fatal("early cancel lost")
	}
	a := q.begin("cancelled", until)
	q.cancel("cancelled")
	if a.issue(now) || a.cancel() != "not_sent" {
		t.Fatal("late queued job ran")
	}
	q.finish("cancelled")
	b := q.begin("in-flight", until)
	if !b.issue(now) || b.cancel() != "result_unknown" || b.issue(now) {
		t.Fatal("unsafe replay or false receipt")
	}
	q.finish("in-flight")
	if q.begin("in-flight", until) != nil {
		t.Fatal("replayed completed id")
	}
	if q.begin("expired-1", now).issue(now) {
		t.Fatal("expired job ran")
	}
	for i := 0; i < 7; i++ {
		if q.begin(fmt.Sprintf("request-%d", i), until) == nil {
			t.Fatal(i)
		}
	}
	if q.begin("overflow", until) != nil {
		t.Fatal("queue cap")
	}
}
func TestBrowserTicketRace(t *testing.T) {
	for i := 0; i < 200; i++ {
		a := &browserTicket{until: time.Now().Add(time.Second)}
		var wg sync.WaitGroup
		var sent bool
		var outcome string
		wg.Add(2)
		go func() { defer wg.Done(); sent = a.issue(time.Now()) }()
		go func() { defer wg.Done(); outcome = a.cancel() }()
		wg.Wait()
		if sent != (outcome == "result_unknown") {
			t.Fatalf("sent=%v outcome=%s", sent, outcome)
		}
	}
}
