package convertcli

import (
	"io"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type gateWriter struct {
	entered, release chan struct{}
	once             sync.Once
}

func (w *gateWriter) Write(b []byte) (int, error) {
	w.once.Do(func() { close(w.entered); <-w.release })
	return len(b), nil
}
func TestDeadlineBetweenFilesKeepsCommittedOutput(t *testing.T) {
	dir := t.TempDir()
	first, second := filepath.Join(dir, "1.yaml"), filepath.Join(dir, "2.yaml")
	o := &Options{Jobs: []Job{{Input: "a", Output: first}, {Input: "b", Output: second}}}
	payload := Payload{Results: []Result{{Input: "a", Output: first, Content: "first"}, {Input: "b", Output: second, Content: "second"}}}
	var r RunState
	if !r.Begin() || r.Begin() {
		t.Fatal("payload accepted more or less than once")
	}
	w := &gateWriter{entered: make(chan struct{}), release: make(chan struct{})}
	codeCh := make(chan int, 1)
	go func() { code, _ := o.FinishTracked(payload, io.Discard, w, &r); r.Finish(code); codeCh <- code }()
	select {
	case <-w.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("first result not written")
	}
	var p Progress
	code, interrupted := r.Stop(2, 0, func(v Progress) { p = v })
	close(w.release)
	if code != 1 || !interrupted || <-codeCh != 1 || p.Completed != 1 || p.Unattempted != 1 || p.InFlight || p.Failed != 0 {
		t.Fatalf("bad interruption: %+v, code %d", p, code)
	}
	if b, e := os.ReadFile(first); e != nil || string(b) != "first" {
		t.Fatalf("first: %q, %v", b, e)
	}
	if _, e := os.Stat(second); !os.IsNotExist(e) {
		t.Fatal("unexpected second file", e)
	}
}
func TestDeadlineWhileOutputIsBlockedReportsUnknown(t *testing.T) {
	o := &Options{Stdout: true, Jobs: []Job{{Input: "source"}}}
	var r RunState
	r.Begin()
	w := &gateWriter{entered: make(chan struct{}), release: make(chan struct{})}
	done := make(chan struct{})
	go func() {
		code, _ := o.FinishTracked(Payload{Stdout: true, Results: []Result{{Input: "source", Content: "a"}}}, w, io.Discard, &r)
		r.Finish(code)
		close(done)
	}()
	select {
	case <-w.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("writer not entered")
	}
	var p Progress
	r.Stop(1, 0, func(v Progress) { p = v })
	close(w.release)
	<-done
	if !p.InFlight || p.Current != "source" || p.Failed != 0 || p.Unattempted != 0 || p.Completed != 0 {
		t.Fatalf("invented I/O outcome: %+v", p)
	}
}
func TestDeadlineBeforeResultAndConcurrentShutdown(t *testing.T) {
	var r RunState
	var reports atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, b := r.Stop(4, time.Millisecond, func(p Progress) {
				reports.Add(1)
				if p.Unattempted != 4 {
					t.Errorf("unexpected count %v", p)
				}
			})
			if c != 1 || !b {
				t.Error("wrong exit")
			}
		}()
	}
	wg.Wait()
	if reports.Load() != 1 || r.Begin() {
		t.Fatal("duplicate diagnostic or late payload")
	}
	var s RunState
	s.Begin()
	s.Finish(0)
	if c, b := s.Stop(3, time.Second, func(p Progress) { t.Error("false timeout") }); c != 0 || b {
		t.Fatal("finished was interrupted")
	}
}
func TestConvertTimeoutArgs(t *testing.T) {
	in := writeFixture(t, t.TempDir(), "a.json", "{}")
	base := []string{"--convert", in, "-t", "yaml", "--stdout"}
	for _, tc := range []struct {
		extra []string
		want  int
	}{{nil, 30}, {[]string{"--timeout=90"}, 90}, {[]string{"--timeout", "1"}, 1}, {[]string{"--timeout=0"}, 0}, {[]string{"--timeout=86401"}, 0}, {[]string{"--timeout=0.5"}, 0}, {[]string{"--timeout=2", "--timeout=3"}, 0}} {
		o, mode, e := ParseArgs(append(append([]string{}, base...), tc.extra...))
		if !mode || (tc.want == 0) != (e != nil) {
			t.Fatalf("%v: %v", tc, e)
		}
		if e == nil && o.ResultTimeout() != time.Duration(tc.want)*time.Second {
			t.Fatalf("wrong timeout %v", o.ResultTimeout())
		}
	}
}
