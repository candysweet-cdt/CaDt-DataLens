package sessionstore

import (
	"os"
	"sync"
	"time"
)

// StartReviewMaintenance is a GUI-host lifecycle helper, not a Wails binding.
// At most one worker per GUI process, not per chat/window. Nothing is created
// merely by starting the application. Read still checks expiry synchronously.
func StartReviewMaintenance(s *Service) func() {
	if s == nil || s.reviews == nil {
		return func() {}
	}
	stop := make(chan struct{})
	var once sync.Once
	sweep := func() {
		if i, e := os.Lstat(s.deps.ReviewRoot); e == nil && i.IsDir() && i.Mode()&os.ModeSymlink == 0 {
			_ = s.reviews.Sweep()
		}
	}
	go func() {
		// A Windows single-instance forwarding process normally exits immediately.
		// Keep its short launch from causing a cache scan or delaying first paint.
		first := time.NewTimer(time.Minute)
		defer first.Stop()
		select {
		case <-stop:
			return
		case <-first.C:
			sweep()
		}
		poll := time.NewTicker(24 * time.Hour)
		defer poll.Stop()
		for {
			select {
			case <-stop:
				return
			case <-poll.C:
				sweep()
			}
		}
	}()
	return func() { once.Do(func() { close(stop) }) }
}
