//go:build windows

package engine

// adaptive.go：密集原生按钮先读标题，只有收窄后才查询对应 UIA 身份。
// 预览行不可执行。只有与实时 UIA 一致的子窗口才签发引用，歧义交回模型。
import (
	"fmt"
	"strings"
	"time"
)

func (c *uiaClient) adaptive(win windowInfo, query string) (snapResult, string, error) {
	hints, err := nativeButtons(win, findOpts{Max: nativeScanBudget + 1})
	if err != nil || (query == "" && len(hints) <= maxFormProbes) {
		return c.observeLive(win, "auto", query)
	}
	selected := captionCandidates(hints, query)
	if len(selected) == 0 {
		return c.observeLive(win, "auto", query)
	}
	if query == "" || len(selected) > maxFormProbes {
		return snapResult{Nodes: selected}, "caption preview", nil
	}
	err = c.do(func() error {
		for i, h := range selected {
			n, e := c.formChild(win, h.HWND)
			if e != nil || n.Rect != h.Rect || n.Name != h.Name || n.runtimeID == "" || !interactiveNode(n) {
				return fmt.Errorf("候选与实际控件不符")
			}
			selected[i] = n
		}
		return nil
	})
	if err != nil {
		return c.observeLive(win, "auto", query)
	}
	return snapResult{Nodes: selected}, "caption matches + UIA", nil
}

func captionCandidates(hints []Node, query string) []Node {
	var rows []Node
	query = strings.ToLower(query)
	for _, n := range hints {
		if strings.Contains(strings.ToLower(n.Name), query) {
			rows = append(rows, Node{Role: "candidate", Name: n.Name, Rect: n.Rect, Enabled: n.Enabled, HWND: n.HWND})
		}
	}
	return rows
}

func (s *probeServer) emptyVision(w windowInfo, out callResult) callResult {
	if foregroundWindow() != w.HWND {
		return errResult("视觉回退要求前台窗口")
	}
	var stamp targetFrame
	if workerActive.Load() {
		stamp = s.frame(w)
	}
	img, origin, err := (captureScope{}).capture(w.HWND)
	now, e := inspectWindow(w.HWND)
	if err != nil || e != nil || now != w || foregroundWindow() != w.HWND {
		return errResult("视觉回退失败或窗口变化")
	}
	shot := s.shots.add(int32(img.Bounds().Dx()), int32(img.Bounds().Dy()), origin.Left, origin.Top, w.HWND, stamp)
	data, err := pngBytes(img)
	if err != nil {
		return errResult(err.Error())
	}
	out.Content = append(out.Content, contentItem{Type: "text", Text: "window image" + shot.note()}, pngContent(data))
	return out
}

type targetMemory struct {
	win               windowInfo
	key, role, action string
	at                time.Time
}

// 只读重定位绝不沿用已经变化的身份，重建控件后由调用方显式选择新引用。
func (s *probeServer) relocateForm(w windowInfo, key string) callResult {
	prev, err := s.refs.lookup(w, key, time.Now())
	parent := s.refs.parents[key]
	if err != nil || parent == 0 || prev.Name == "" || !formRole(prev.Role) {
		return errResult("仅支持有效且有名的原生表单引用")
	}
	for k, n := range s.refs.refs {
		if k != key && n.Name == prev.Name && n.Role == prev.Role && s.refs.parents[k] == parent {
			return errResult("原引用存在同名同类控件，无法重定位")
		}
	}
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	s.reuse.clear()
	at := time.Now()
	snap, err := c.snapshot(w.HWND, walkOpts{TrackControls: true}, false)
	if err != nil || snap.Stop != "" {
		return errResult("无法完整检查重定位候选")
	}
	index := -1
	for i, n := range snap.Nodes {
		if n.HWND == 0 || n.Name != prev.Name || n.Role != prev.Role {
			continue
		}
		p, _, _ := procGetAncestor.Call(n.HWND, 1)
		if p != parent {
			continue
		}
		if index >= 0 {
			return errResult("存在多个重定位候选")
		}
		index = i
	}
	current, err := inspectWindow(w.HWND)
	if index < 0 || err != nil || current != w {
		return errResult("未找到原父窗口下的唯一同名控件")
	}
	keys := s.refs.bind(w, snap.Nodes, at)
	s.observation = observation{}
	if keys[index] == "" || s.refs.parents[keys[index]] != parent {
		return errResult("候选不能安全引用")
	}
	rows := compactRows(snap.Nodes[index:index+1], keys[index:index+1], "detail", "")
	if len(rows) != 1 {
		return errResult("候选不可见")
	}
	return textResult("review candidate; no input sent\n" + rows[0])
}

func (s *probeServer) controlContext(w windowInfo, title string) callResult {
	if foregroundWindow() != w.HWND {
		return errResult("context 需要前台窗口")
	}
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	focus := "unknown"
	err = c.do(func() error {
		e, err := c.auto.focusedElement()
		if err != nil {
			return err
		}
		defer e.release()
		focus = c.elementRole(e)
		return nil
	})
	if foregroundWindow() != w.HWND {
		return errResult("焦点窗口变化")
	}
	if err != nil {
		focus = "unknown"
	}
	text := fmt.Sprintf("window=%s focus_role=%s", title, focus)
	m := s.lastTarget
	if sameWindow(m.win, w) && time.Since(m.at) < refLifetime {
		text += " last=" + m.action + " role=" + m.role
		if _, err := s.refs.lookup(w, m.key, time.Now()); err == nil {
			text += " ref=" + m.key
		}
	}
	return textResult(text)
}
