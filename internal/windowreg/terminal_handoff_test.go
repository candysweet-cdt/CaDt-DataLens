package windowreg

import (
	"sync"
	"sync/atomic"
	"testing"
)

func TestTerminalHandoffElectionAndStaleReceipt(t *testing.T) {
	r := New[int]()
	main := r.Add(Spec{Name: "main", Mode: ModeMain})
	main.SetWindow(7)
	reg := func(id, name string, handle int) bool {
		return r.WithTerminalReceiver(name, id, func(w int) bool { return w == handle }, func() {})
	}
	if !reg("A", "main", 7) {
		t.Fatal("main initially owns A")
	}
	var wins atomic.Int32
	var wg sync.WaitGroup
	out := make(chan *State[int], 32)
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, new := r.ReserveTerminal("A", "main")
			if new {
				wins.Add(1)
			}
			out <- s
		}()
	}
	wg.Wait()
	close(out)
	var s *State[int]
	for item := range out {
		if s != nil && s != item {
			t.Fatal("competing windows")
		}
		s = item
	}
	s.SetWindow(8)
	if wins.Load() != 1 || reg("A", "main", 7) || !reg("A", s.Name(), 8) || reg("B", s.Name(), 8) || reg("A", s.Name(), 9) {
		t.Fatal("wrong elected receiver")
	}
	r.Remove(s.Name())
	if reg("A", s.Name(), 8) || !reg("A", "main", 7) {
		t.Fatal("stale return")
	}
	next, _ := r.ReserveTerminal("A", "main")
	next.SetWindow(10)
	if next.Name() == s.Name() || reg("A", s.Name(), 8) || reg("A", next.Name(), 8) || !reg("A", next.Name(), 10) {
		t.Fatal("old incarnation replaced current receiver")
	}
}
