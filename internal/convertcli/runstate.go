// Package convertcli owns per-file conversion and shutdown accounting.
package convertcli

import (
	"sync"
	"time"
)

// RunState arbitrates the single payload and its deadline. Its zero value is ready.
// No mutex is held while converting, writing an output, or emitting diagnostics.
type RunState struct {
	mu         sync.Mutex
	workerDone chan struct{}
	stopDone   chan struct{}
	finished   bool
	code       int
	progress   Progress
}

type Progress struct {
	Completed, Failed, Unattempted int
	InFlight                       bool
	Current                        string
}

func (r *RunState) Begin() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.workerDone != nil || r.stopDone != nil {
		return false
	}
	r.workerDone = make(chan struct{})
	return true
}

func (r *RunState) Finish(code int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.code, r.finished = code, true
	close(r.workerDone)
}

func (r *RunState) startItem(name string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopDone != nil {
		return false
	}
	r.progress.InFlight, r.progress.Current = true, name
	return true
}

func (r *RunState) endItem(ok bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.progress.InFlight, r.progress.Current = false, ""
	if ok {
		r.progress.Completed++
	} else {
		r.progress.Failed++
	}
}

// Stop fences off future writes immediately. An already-started atomic write gets
// a bounded grace period; never infer its outcome from the target's existence.
func (r *RunState) Stop(total int, grace time.Duration, report func(Progress)) (code int, interrupted bool) {
	r.mu.Lock()
	if done := r.stopDone; done != nil {
		r.mu.Unlock()
		<-done // The first interrupter owns the one terminal diagnostic.
		return 1, true
	}
	if r.finished {
		code = r.code
		r.mu.Unlock()
		return code, false
	}
	r.stopDone = make(chan struct{})
	done, worker := r.stopDone, r.workerDone
	r.mu.Unlock()
	if worker != nil {
		timer := time.NewTimer(grace)
		select {
		case <-worker:
		case <-timer.C:
		}
		timer.Stop()
	}
	r.mu.Lock()
	p := r.progress
	r.mu.Unlock()
	p.Unattempted = total - p.Completed - p.Failed
	if p.InFlight {
		p.Unattempted--
	}
	defer close(done)
	report(p)
	return 1, true
}
