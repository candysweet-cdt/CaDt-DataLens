//go:build windows

package engine

import "sync"

type targetEpoch struct {
	foreground, changes uint64
}

type windowEvents struct {
	mu             sync.Mutex
	valid          bool
	seq, fg, floor uint64
	closed         map[uintptr]uint64
	changed        map[uintptr]uint64
}

func (w *windowEvents) ready() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.valid
}

func (w *windowEvents) destroyed(hwnd uintptr) uint64 {
	w.mu.Lock()
	defer w.mu.Unlock()
	return max(w.floor, w.closed[hwnd])
}

func (w *windowEvents) epoch(hwnd uintptr) targetEpoch {
	w.mu.Lock()
	defer w.mu.Unlock()
	return targetEpoch{w.fg, max(w.floor, w.changed[hwnd])}
}

func (w *windowEvents) event(event, hwnd uintptr, object int32, child uintptr) {
	if event == 3 {
		w.mu.Lock()
		w.fg++
		w.mu.Unlock()
		return
	}
	if hwnd == 0 || (object != 0 && object != -4) {
		return
	}
	// Never treat a focus or object-tree update as proof of navigation; it
	// simply invalidates visual authority. Include value changes because a
	// browser can navigate without changing its top-level title.
	switch event {
	case 0x8000, 0x8001, 0x8002, 0x8003, 0x8004, 0x8005, 0x800B, 0x800C, 0x800E: // create/destroy/show/hide/reorder/focus/location/name
	default:
		return
	}
	root, _, _ := procGetAncestor.Call(hwnd, 2)
	if root == 0 {
		root = hwnd
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.seq++
	if len(w.changed)+len(w.closed) >= 1024 {
		clear(w.changed)
		clear(w.closed)
		w.floor = w.seq
	}
	w.changed[root] = w.seq
	if event == 0x8001 && object == 0 && child == 0 {
		w.closed[hwnd] = w.seq
	}
}

func (w *windowEvents) start() func() {
	w.closed = make(map[uintptr]uint64)
	w.changed = make(map[uintptr]uint64)
	a, stopA := watchWithSink(3, 3, 0, watchSink{event: w.event, failed: w.failed})
	b, stopB := watchWithSink(0x8000, 0x800E, 0, watchSink{event: w.event, failed: w.failed})
	w.mu.Lock()
	w.valid = a != nil && b != nil && w.seq != ^uint64(0)
	w.mu.Unlock()
	return func() { stopB(); stopA(); w.failed() }
}

func (w *windowEvents) failed() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.valid = false
	w.seq = ^uint64(0)
}
