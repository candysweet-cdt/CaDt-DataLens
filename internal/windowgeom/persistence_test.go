package windowgeom

import (
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestPersistenceDebounceAndRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		loads, failures := 0, 0
		var writes atomic.Int32 // 虚拟时间推进本身不在计时器写入和主协程采样之间建立 happens-before。
		full := errors.New("full")
		p := NewPersistence(func() string { loads++; return "" }, func(err error) {
			if !errors.Is(err, full) {
				t.Errorf("error=%v", err)
			}
			failures++
		})
		p.save = func(*Store) error {
			if writes.Add(1) == 1 {
				return full
			}
			return nil
		}
		if err := p.Flush(); err != nil || loads != 0 {
			t.Fatal("idle flush loaded storage")
		}
		a := Rect{Width: 800, Height: 600}
		p.Put("main", a)
		old := p.revision
		time.Sleep(499 * time.Millisecond)
		a.Width++
		p.Put("main", a)
		if err := p.commit(old, false); err != nil {
			t.Fatal(err)
		}
		time.Sleep(499 * time.Millisecond)
		synctest.Wait()
		if writes.Load() != 0 || loads != 1 {
			t.Fatalf("premature save: %d writes %d loads", writes.Load(), loads)
		}
		time.Sleep(time.Millisecond)
		synctest.Wait()
		if writes.Load() != 1 || failures != 1 || !p.dirty {
			t.Fatalf("lost failed update: %d writes %d failures", writes.Load(), failures)
		}
		if err := p.Flush(); err != nil {
			t.Fatal(err)
		}
		p.Put("main", a)
		if err := p.Flush(); err != nil || writes.Load() != 2 || p.dirty {
			t.Fatalf("retry or redundant save: writes=%d, err=%v", writes.Load(), err)
		}
	})
}

func TestPersistenceFlushJoinsWriter(t *testing.T) {
	path := filepath.Join(t.TempDir(), "window-state.json")
	p := NewPersistence(func() string { return path }, func(err error) { t.Errorf("async save: %v", err) })
	p.delay = time.Hour
	var writing atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	first := Rect{Width: 800, Height: 600}
	latest := Rect{Width: 1000, Height: 720}
	p.save = func(s *Store) error {
		if writing.Add(1) != 1 {
			t.Error("overlapping writers")
		}
		defer writing.Add(-1)
		r, _ := s.Get("main")
		if r == first {
			close(started)
			<-release
		}
		// 模拟已经取到旧快照，但原子替换还没完成。
		snapshot := Load(path)
		snapshot.Put("main", r)
		return snapshot.Save()
	}
	p.Put("main", first)
	rev := p.revision
	p.timer.Stop()
	writer := make(chan error, 1)
	go func() { writer <- p.commit(rev, false) }()
	<-started
	p.Put("main", latest)
	flushed := make(chan error, 2)
	for range 2 {
		go func() { flushed <- p.Flush() }()
	}
	select {
	case <-flushed:
		close(release)
		t.Fatal("flush returned before in-flight save")
	case <-time.After(15 * time.Millisecond):
	}
	close(release)
	if err := <-writer; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := <-flushed; err != nil {
			t.Fatal(err)
		}
	}
	if got, ok := Load(path).Get("main"); !ok || got != latest {
		t.Fatalf("lost newest bounds: %+v", got)
	}
	if err := p.commit(rev, false); err != nil || p.dirty {
		t.Fatalf("stale callback: %v", err)
	}
}
