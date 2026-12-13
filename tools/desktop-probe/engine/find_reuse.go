//go:build windows

package engine

// find_reuse.go：只读 Find 和文本 Snapshot 可显式共享一棵完整树的值，
// 按进程监听变化，事件可能延迟或漏报，所以仍从采集开始计时且不续期。

import (
	"fmt"
	"strings"
	"sync"
	"time"
)

type findReuse struct {
	frame     snapResult
	index     snapshotIndex
	events    <-chan struct{}
	dirty     *changeBatch
	refreshed string
	stop      func()
}

func (r *findReuse) clear() {
	if r.stop != nil {
		r.stop()
	}
	*r = findReuse{}
}

func (r *findReuse) start(pid uint32) {
	r.clear()
	if pid == 0 {
		return
	}
	dirty := new(changeBatch)
	events, cancel := watchEvents(0x8000, 0x80ff, pid, dirty)
	if events == nil {
		return
	}
	stop := sync.OnceFunc(cancel)
	timer := time.AfterFunc(3*time.Second, stop)
	r.events = events
	r.dirty = dirty
	r.stop = func() {
		timer.Stop()
		stop()
	}
}

func (r *findReuse) valid(win windowInfo, age time.Duration, now time.Time) bool {
	if r.events == nil || r.index.names == nil || win != r.index.window || now.Sub(r.index.at) >= age {
		r.clear()
		return false
	}
	select {
	case <-r.events:
		r.clear()
		return false
	default:
		return true
	}
}

// 只有命中才返回历史采集时间。只缓存默认预算、默认可见范围的完整树。
func (r *findReuse) capture(c *uiaClient, win windowInfo, age time.Duration) (snapResult, time.Time, error) {
	r.refreshed = ""
	if r.valid(win, age, time.Now()) && r.refreshChanged(c, win, age) {
		return r.frame, r.index.at, nil
	}
	r.start(win.PID)
	start := time.Now()
	snap, err := c.snapshot(win.HWND, walkOpts{TrackControls: true}, false)
	if err != nil || snap.Stop != "" || r.events == nil {
		r.clear()
	} else {
		r.frame = snap
		r.index.store(win, snap.Nodes, start)
		r.valid(win, age, time.Now())
	}
	return snap, time.Time{}, err
}

func snapshotReuseAge(args map[string]any) (time.Duration, error) {
	if _, ok := args["max_age_ms"]; !ok {
		return 0, nil
	}
	ms, ok := intArgOK(args, "max_age_ms")
	if !ok || ms < 1 || ms > 3000 {
		return 0, fmt.Errorf("max_age_ms 必须为 1..3000")
	}
	if boolArg(args, "use_vision") || strings.TrimSpace(strArg(args, "save_path")) != "" ||
		boolArg(args, "include_actions") || boolArg(args, "include_offscreen") ||
		args["region"] != nil || args["display"] != nil || args["depth"] != nil || args["max_nodes"] != nil ||
		(args["use_ui_tree"] != nil && !boolArg(args, "use_ui_tree")) {
		return 0, fmt.Errorf("max_age_ms 仅用于默认范围和预算的纯文本快照")
	}
	return time.Duration(ms) * time.Millisecond, nil
}

func (s *probeServer) findRecent(win windowInfo, f findOpts, age time.Duration) callResult {
	if err := f.compile(); err != nil {
		return errResult(err.Error())
	}
	r := &s.reuse
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	snap, cachedAt, err := r.capture(c, win, age)
	if err != nil {
		return errResult("Find 失败：" + err.Error())
	}
	if !cachedAt.IsZero() {
		now := time.Now()
		hits, err := r.index.search(win, r.index.seq, f, now)
		if err != nil {
			return errResult(err.Error())
		}
		return textResult(r.note(now) + "\n" + formatFindMatches(f.Name, hits))
	}
	var hits []Node
	for _, n := range snap.Nodes {
		if f.match(n) {
			hits = append(hits, n)
			if len(hits) == f.Max {
				break
			}
		}
	}
	if snap.Stop != "" {
		return textResult(fmt.Sprintf("Find truncated (%s), narrow the search. ", snap.Stop) + formatFindMatches(f.Name, hits))
	}
	return textResult("fresh UIA\n" + formatFindMatches(f.Name, hits))
}
