package lightedit

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func requireJob(t *testing.T, jobs <-chan int, want int) {
	t.Helper()
	select {
	case got := <-jobs:
		if got != want {
			t.Fatalf("job=%d want=%d", got, want)
		}
	case <-time.After(time.Second):
		t.Fatalf("missing job %d", want)
	}
}

func requireNoJob(t *testing.T, jobs <-chan int) {
	t.Helper()
	select {
	case got := <-jobs:
		t.Fatalf("barrier let job %d through", got)
	case <-time.After(20 * time.Millisecond):
	}
}

func TestLaunchQueueGatesFIFO(t *testing.T) {
	var q LaunchQueue
	seen := make(chan int, 3)
	q.Await("main")
	q.Await("light-1")
	q.Submit(func() { seen <- 1; q.Await("light-2") })
	q.Submit(func() { seen <- 2 })
	q.Submit(func() { seen <- 3 })
	requireNoJob(t, seen)
	q.Start()
	q.Start()
	requireNoJob(t, seen)
	q.Ready("light-1")
	q.Ready("wrong")
	requireNoJob(t, seen)
	q.Ready("main")
	requireJob(t, seen, 1)
	requireNoJob(t, seen) // The first launch itself introduced a readiness barrier.
	q.Ready("light-2")
	requireJob(t, seen, 2)
	requireJob(t, seen, 3)
}

func TestLaunchQueueTimeoutAndOtherWindow(t *testing.T) {
	var q LaunchQueue
	seen := make(chan int, 1)
	q.await("timeout", 20*time.Millisecond)
	q.Await("still-open")
	q.Submit(func() { seen <- 1 })
	q.Start()
	requireNoJob(t, seen)
	q.Ready("still-open")
	requireJob(t, seen, 1)
}

func TestLaunchQueueConcurrentSubmissionsStaySerial(t *testing.T) {
	var q LaunchQueue
	var wg sync.WaitGroup
	var executing, overlaps atomic.Int32
	done := make(chan struct{}, 48)
	q.Start()
	for range cap(done) {
		wg.Go(func() {
			q.Submit(func() {
				if executing.Add(1) != 1 {
					overlaps.Add(1)
				}
				time.Sleep(time.Millisecond)
				executing.Add(-1)
				done <- struct{}{}
			})
		})
	}
	wg.Wait()
	timeout := time.After(time.Second)
	for range cap(done) {
		select {
		case <-done:
		case <-timeout:
			t.Fatal("some launches were lost")
		}
	}
	if overlaps.Load() != 0 {
		t.Fatal("replays overlapped")
	}
}
