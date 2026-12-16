package lightedit

import (
	"sync"
	"time"
)

const launchReadyTimeout = 12 * time.Second

// LaunchQueue serializes warm-start launch jobs in arrival order, gated by
// host startup and the readiness of any windows it is currently opening.
// Its zero value queues jobs until the host calls Start. Jobs must finish
// before the next job can run; they execute outside the queue lock.
type LaunchQueue struct {
	mu       sync.Mutex
	started  bool
	running  bool
	awaiting map[string]*time.Timer
	jobs     []func()
}

func (q *LaunchQueue) Start() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.started = true
	q.kick()
}

// Await pauses new jobs until this unique window is ready or times out.
// Calling Await twice for an already pending window doesn't extend its time.
func (q *LaunchQueue) Await(name string) { q.await(name, launchReadyTimeout) }

func (q *LaunchQueue) await(name string, timeout time.Duration) {
	if name == "" {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.awaiting == nil {
		q.awaiting = make(map[string]*time.Timer)
	}
	if q.awaiting[name] != nil {
		return
	}
	var timer *time.Timer
	timer = time.AfterFunc(timeout, func() {
		q.mu.Lock()
		defer q.mu.Unlock()
		// Ignore stale timeouts if Ready removed this entry and a later
		// creation already started awaiting another window of the same name.
		if q.awaiting[name] == timer {
			delete(q.awaiting, name)
			q.kick()
		}
	})
	q.awaiting[name] = timer
}

func (q *LaunchQueue) Ready(name string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if t := q.awaiting[name]; t != nil {
		t.Stop()
		delete(q.awaiting, name)
	}
	q.kick()
}

func (q *LaunchQueue) Submit(job func()) {
	if job == nil {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	q.jobs = append(q.jobs, job)
	q.kick()
}

// kick is called only with mu held; no work runs on the caller's thread.
func (q *LaunchQueue) kick() {
	if !q.running && q.started && len(q.awaiting) == 0 && len(q.jobs) > 0 {
		q.running = true
		go q.drain()
	}
}

func (q *LaunchQueue) drain() {
	for {
		q.mu.Lock()
		if len(q.awaiting) != 0 || len(q.jobs) == 0 {
			q.running = false
			q.mu.Unlock()
			return
		}
		job := q.jobs[0]
		q.jobs[0] = nil
		q.jobs = q.jobs[1:]
		if len(q.jobs) == 0 {
			q.jobs = nil
		}
		q.mu.Unlock()
		job()
	}
}
