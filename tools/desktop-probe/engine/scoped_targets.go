//go:build windows

package engine

import (
	"errors"
	"fmt"
	"image"
	"sort"
	"strings"
	"time"
)

type targetFrame struct {
	events   *windowEvents
	window   windowInfo
	owner    string
	epoch    targetEpoch
	created  time.Time
	identity windowIdentity
	closed   uint64
	activity targetActivity
	dpi      uint32
}

// Private, coarse Windows-session input marker. Sample only at observation
// and guarded reuse; never collect content or attribute it to a window/person.
type targetActivity struct {
	stamp uint32
	known bool
}

var procTopWindowDPI = user32.NewProc("GetDpiForWindow")

func windowDPI(hwnd uintptr) uint32 {
	if procTopWindowDPI.Find() != nil {
		return 0
	}
	value, _, _ := procTopWindowDPI.Call(hwnd)
	return uint32(value)
}

var errTargetActivity = errors.New("目标变化：上次观察后系统输入状态变化或无法确认，来源未知。请对当前窗口重新 Observe 或取新截图；不要重放已发送的动作")

func (a targetActivity) check(current uint32, err error) error {
	if !a.known || err != nil || current != a.stamp {
		return errTargetActivity
	}
	return nil
}

// Worker owns an authorized foreground lease here. Do not sample on read-only
// use, for the legacy probe, or while looking at a different target.
func (f targetFrame) checkActivity(lease *inputLease) error {
	if f.events == nil || lease == nil {
		return nil
	}
	if f.window.HWND != lease.foreground || f.window.HWND != foregroundWindow() {
		return errTargetActivity
	}
	return f.activity.check(inputStamp())
}

func (s *probeServer) frame(w windowInfo) targetFrame {
	id, _ := identifyWindow(w)
	f := targetFrame{events: &s.changes, window: w, owner: s.ownerKey(), epoch: s.changes.epoch(w.HWND), created: time.Now(),
		identity: id, closed: s.changes.destroyed(w.HWND)}
	if id.hwnd != 0 && w.HWND == foregroundWindow() {
		stamp, err := inputStamp()
		f.activity = targetActivity{stamp, err == nil}
		f.dpi = windowDPI(w.HWND)
	}
	return f
}

func (f targetFrame) current(owner string) error {
	if f.events == nil {
		return nil
	} // legacy probe only; worker guard enabled when issued
	if !f.events.ready() || owner != f.owner || f.identity.hwnd == 0 || f.events.destroyed(f.window.HWND) != f.closed || time.Since(f.created) >= refLifetime ||
		f.events.epoch(f.window.HWND) != f.epoch || foregroundWindow() != f.window.HWND {
		return fmt.Errorf("目标引用已过期或页面/前台已变化；重新 Observe 或取得带编号快照")
	}
	current, err := inspectWindow(f.window.HWND)
	if err != nil || current != f.window {
		return fmt.Errorf("目标引用已过期或窗口已变化；重新观察")
	}
	if f.dpi != 0 && windowDPI(f.window.HWND) != f.dpi {
		return fmt.Errorf("目标变化：窗口缩放已变化，请重新观察")
	}
	id, ok := identifyWindow(current)
	if !ok || id != f.identity {
		return fmt.Errorf("目标引用已过期或窗口身份已变化；重新观察")
	}
	return nil
}

// A scope identifies a semantic subtree, not a position to click. Coordinates
// below are private to the capture/cropping code.
func scopedTargets(request string, dialogWindow bool, web bool, nodes []Node, win image.Rectangle) (string, []Node, image.Rectangle, error) {
	type group struct {
		start, end int
		area       image.Rectangle
	}
	var docs, dialogs, toolbar []group
	for i, n := range nodes {
		isToolbar := n.Role == "toolbar" || n.Role == "tab" || n.Role == "menubar" || n.Role == "titlebar"
		isDialog := n.Role == "dialog" || n.dialog
		if n.Offscreen || n.Rect.Empty() || n.Role != "document" && !isDialog && !isToolbar {
			continue
		}
		if !image.Rect(int(n.Rect.X), int(n.Rect.Y), int(n.Rect.X+n.Rect.W), int(n.Rect.Y+n.Rect.H)).Overlaps(win) {
			continue
		}
		target := &docs
		if isDialog {
			target = &dialogs
		} else if isToolbar {
			target = &toolbar
		}
		if len(*target) > 0 && (*target)[len(*target)-1].end > i {
			continue
		} // nested frames belong to the parent document
		end := i + 1
		for end < len(nodes) && nodes[end].Depth > n.Depth {
			end++
		}
		*target = append(*target, group{i, end, image.Rect(int(n.Rect.X), int(n.Rect.Y), int(n.Rect.X+n.Rect.W), int(n.Rect.Y+n.Rect.H)).Intersect(win)})
	}
	scope := request
	if scope == "auto" {
		switch {
		case dialogWindow || len(dialogs) > 0:
			scope = "dialog"
		case web || len(docs) > 0:
			scope = "document"
		default:
			scope = "window"
		}
	}
	switch scope {
	case "dialog", "document":
		x := docs
		if scope == "dialog" {
			x = dialogs
			if dialogWindow && len(dialogs) == 0 {
				return scope, nodes, win, nil
			}
		}
		if len(x) != 1 {
			return scope, nil, image.Rectangle{}, fmt.Errorf("无法唯一确认 %s 区域（%d 个）；用 Observe 查看当前前台或由用户切换弹窗。不按区域中心点击", scope, len(x))
		}
		return scope, nodes[x[0].start+1 : x[0].end], x[0].area, nil
	case "chrome":
		if len(dialogs) > 0 || dialogWindow {
			return scope, nil, image.Rectangle{}, fmt.Errorf("存在弹窗；先观察 dialog，不能在后方浏览器工具栏找目标")
		}
		if len(docs) == 0 {
			// Without a verified document boundary, an HTML toolbar could
			// otherwise be mistaken for browser chrome on a partial UIA tree.
			return scope, nil, image.Rectangle{}, fmt.Errorf("网页文档边界不可确认，暂不给工具栏签发操作编号；先 Observe 核对前台或请用户切换")
		}
		var chrome []Node
		var area image.Rectangle
		for i, n := range nodes {
			inDoc := false
			for _, d := range docs {
				if i >= d.start && i < d.end {
					inDoc = true
					break
				}
			}
			inToolbar := false
			for _, bar := range toolbar {
				if i > bar.start && i < bar.end {
					inToolbar = true
					break
				}
			}
			if inDoc || !inToolbar || !interactiveNode(n) || containerRole(n.Role) {
				continue
			}
			chrome = append(chrome, n)
			area = area.Union(image.Rect(int(n.Rect.X), int(n.Rect.Y), int(n.Rect.X+n.Rect.W), int(n.Rect.Y+n.Rect.H)).Intersect(win))
		}
		if len(chrome) == 0 {
			return scope, nil, image.Rectangle{}, fmt.Errorf("未发现有明确 UIA 工具栏或标签栏祖先的可操作目标；用 Observe 查看，不能把整个浏览器窗口当成工具栏")
		}
		return scope, chrome, area, nil
	case "window":
		return scope, nodes, win, nil
	default:
		return scope, nil, image.Rectangle{}, fmt.Errorf("scope 应为 auto、document、chrome、dialog 或 window")
	}
}

func scopedLabelNodes(nodes []Node) []Node {
	counts := make(map[string]int)
	for _, n := range nodes {
		if n.runtimeID != "" {
			counts[n.runtimeID]++
		}
	}
	out := make([]Node, 0, len(nodes))
	for _, n := range nodes {
		if n.runtimeID != "" && counts[n.runtimeID] == 1 && n.Name != "" && !n.Password && n.ItemStatus != "protected" &&
			!containerRole(n.Role) && interactiveNode(n) {
			out = append(out, n)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Rect.Y != out[j].Rect.Y {
			return out[i].Rect.Y < out[j].Rect.Y
		}
		return out[i].Rect.X < out[j].Rect.X
	})
	return out[:min(len(out), 48)]
}

func labelList(nodes []Node) string {
	var b strings.Builder
	for _, n := range nodes {
		fmt.Fprintf(&b, "\n  %d %s %q", n.ID, n.Role, truncate(n.Name, 70))
	}
	if len(nodes) == 0 {
		b.WriteString("\n没有可安全定位的编号；请 Observe、Find(action=list) 或请用户接管，不点击空白区域。")
	}
	return b.String()
}

func (s *probeServer) foregroundTarget(token string) (windowInfo, error) {
	if !strings.HasPrefix(token, windowIDPrefix) {
		return windowInfo{}, fmt.Errorf("window 必须使用 ListWindows 签发的 win@... 引用")
	}
	w, err := s.toolWindow(token)
	if err != nil {
		return windowInfo{}, err
	}
	if foregroundWindow() != w.HWND {
		return windowInfo{}, fmt.Errorf("目标不在前台；用 App(mode=focus,window=win@...) 后重新观察")
	}
	return w, nil
}

func (s *probeServer) imageTarget(frame targetFrame, p screenPoint) (targetRef, error) {
	if frame.events == nil {
		return targetRef{}, fmt.Errorf("截图没有可安全复核的前台身份；重新取得带编号快照")
	}
	if err := frame.current(s.ownerKey()); err != nil {
		return targetRef{}, err
	}
	if err := frame.checkActivity(workerInput.Load()); err != nil {
		return targetRef{}, err
	}
	h, _, _ := procWindowFromPoint.Call(pointArgs(p.x, p.y)...)
	root, _, _ := procGetAncestor.Call(h, 2)
	if root != frame.window.HWND {
		return targetRef{}, fmt.Errorf("截图落点已被遮挡或不在此窗口；重新观察")
	}
	c, err := s.client()
	if err != nil {
		return targetRef{}, err
	}
	var n Node
	err = c.do(func() error {
		e, err := c.auto.elementAt(p.x, p.y)
		if err != nil {
			return err
		}
		defer e.release()
		fresh, err := e.updatedCache(c.cacheElem)
		if err != nil {
			return err
		}
		defer fresh.release()
		n = c.rowCore(fresh, 0)
		if n.Role == "edit" {
			protected, e := fresh.boolProp(sElemCurrentIsPassword)
			if e != nil || protected {
				return fmt.Errorf("无法确认普通输入框")
			}
		}
		n.runtimeID = elementRuntimeID(fresh)
		return nil
	})
	if err != nil || n.runtimeID == "" || n.Name == "" || n.Password || n.ItemStatus == "protected" || !interactiveNode(n) ||
		containerRole(n.Role) || p.x < n.Rect.X || p.x >= n.Rect.X+n.Rect.W || p.y < n.Rect.Y || p.y >= n.Rect.Y+n.Rect.H {
		return targetRef{}, fmt.Errorf("图片落点不是当前窗口内可确认的唯一操作控件；用带编号快照、Find 列候选或请用户操作")
	}
	if err := frame.current(s.ownerKey()); err != nil {
		return targetRef{}, err
	}
	return targetRef{frame.window, n}, nil
}
