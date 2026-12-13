//go:build windows

package engine

// 观察质量只用统计值与窗口身份。历史明显退化或仅有容器时才重新采样。
import (
	"fmt"
	"hash/fnv"
	"strings"
	"time"
)

type pageQuality struct {
	window                                      windowInfo
	at                                          time.Time
	total, controls, containers, content, depth int
	loading                                     bool
	fingerprint                                 uint64
}

func measurePage(w windowInfo, nodes []Node) pageQuality {
	q := pageQuality{window: w, at: time.Now()}
	h := fnv.New64a()
	for _, n := range nodes {
		if n.Offscreen || n.Rect.Empty() {
			continue
		}
		q.total++
		q.depth = max(q.depth, n.Depth)
		if interactiveNode(n) {
			q.controls++
		}
		switch n.Role {
		case "pane", "window", "group", "custom", "document":
			q.containers++
		default:
			if n.Name != "" {
				q.content++
			}
		}
		switch strings.ToLower(strings.TrimSpace(n.Name)) {
		case "loading", "loading...", "加载中", "加载中...", "正在加载…":
			q.loading = true
		}
		if n.ItemStatus != "protected" && !n.Password {
			fmt.Fprint(h, n.Role, "\x00", n.Name, n.Rect, n.Enabled, n.ItemStatus)
		}
	}
	q.fingerprint = h.Sum64()
	return q
}
func (q pageQuality) state(prev pageQuality) string {
	if q.loading {
		return "loading"
	}
	if q.total == 0 || q.total >= 5 && q.containers*5 >= q.total*4 && q.controls < 3 || q.total >= 8 && q.depth <= 1 && q.content == 0 {
		return "partial"
	}
	if sameWindow(q.window, prev.window) && q.at.Sub(prev.at) < 30*time.Second && prev.total >= 24 && q.total*3 < prev.total && q.controls*2 < prev.controls {
		return "partial"
	}
	return "stable"
}
func (s *probeServer) assess(c *uiaClient, w windowInfo, snap snapResult, source string) (snapResult, string, error) {
	var q pageQuality
	for attempt := 0; ; attempt++ {
		q = measurePage(w, snap.Nodes)
		prev := s.quality
		if source == "live form only" {
			prev = pageQuality{}
		}
		state := q.state(prev)
		if state == "stable" || attempt >= 2 || snap.Stop != "" {
			if state == "stable" && snap.Stop == "" && source != "live form only" {
				s.quality = q
			}
			return snap, fmt.Sprintf("%s quality=%s nodes=%d controls=%d retries=%d", source, state, q.total, q.controls, attempt), nil
		}
		time.Sleep(time.Duration(120+attempt*60) * time.Millisecond)
		current, err := inspectWindow(w.HWND)
		if err != nil || current != w {
			return snap, source, fmt.Errorf("稳定性复查期间窗口变化")
		}
		snap, err = c.snapshot(w.HWND, walkOpts{TrackControls: true, Budget: 1200 * time.Millisecond}, false)
		if err != nil {
			return snap, source, err
		}
		source = "live UIA"
	}
}
