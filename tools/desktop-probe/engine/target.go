//go:build windows

package engine

// target.go：把截图中实际画出的编号绑定到窗口和元素快照。
// 只保留 Go 数据，执行前在 UIA 线程复查命中位置，不保留 COM 句柄。

import (
	"fmt"
	"regexp"
	"strings"
	"time"
	"unsafe"
)

var (
	procWindowFromPoint = user32.NewProc("WindowFromPoint")
	procGetAncestor     = user32.NewProc("GetAncestor")
)

func pointArgs(x, y int32) []uintptr {
	if unsafe.Sizeof(uintptr(0)) == 4 {
		return []uintptr{uintptr(uint32(x)), uintptr(uint32(y))}
	}
	return []uintptr{uintptr(uint64(uint32(x)) | uint64(uint32(y))<<32)}
}

func inspectWindow(hwnd uintptr) (windowInfo, error) {
	w := windowInfo{HWND: hwnd}
	if hwnd == 0 {
		return w, fmt.Errorf("没有目标窗口")
	}
	procGetWindowThreadProcID.Call(hwnd, uintptr(unsafe.Pointer(&w.PID)))
	ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&w.Rect)))
	if w.PID == 0 || ok == 0 {
		return w, fmt.Errorf("窗口已关闭")
	}
	w.Title = windowTitle(hwnd)
	return w, nil
}

// MCP 的 window 参数对齐 p5 的不区分大小写正则；多个窗口不替用户猜测。
// 最小化的窗口不算匹配（实机：window="时空纪元" 命中了一个最小化的夸克窗口，截回 237×39 的空白）；
// 只有最小化窗口匹配时点名报错并列出可见窗口。
func toolWindow(pattern string) (windowInfo, error) {
	if strings.TrimSpace(pattern) == "" {
		return inspectWindow(foregroundWindow())
	}
	re, err := regexp.Compile("(?i)" + pattern)
	if err != nil {
		return windowInfo{}, fmt.Errorf("窗口正则无效：%w", err)
	}
	var hit, iconic windowInfo
	for _, w := range listWindows() {
		if !re.MatchString(w.Title) {
			continue
		}
		if minimizedWindow(w) {
			iconic = w
			continue
		}
		if hit.HWND != 0 {
			return windowInfo{}, fmt.Errorf("多个窗口匹配 %q，请收窄 window", pattern)
		}
		hit = w
	}
	if hit.HWND == 0 {
		if iconic.HWND != 0 {
			return hit, fmt.Errorf("匹配 %q 的只有已最小化的窗口「%s」，无法观察或操作；请改用可见窗口的标题（当前可见：%s）",
				pattern, truncate(iconic.Title, 60), visibleTitles(iconic.HWND, 8))
		}
		return hit, fmt.Errorf("没有标题匹配 %q 的可见窗口", pattern)
	}
	return hit, nil
}

type targetRef struct {
	window windowInfo
	node   Node
}

// runMCP 串行处理请求，仅成功返回的标注图能签发编号。编号不跨快照复用。
type labelCache struct {
	next  int
	refs  map[int]targetRef
	frame targetFrame
}

func (l *labelCache) number(nodes []Node) {
	for i := range nodes {
		l.next++
		nodes[i].ID = l.next
	}
}

func (l *labelCache) issue(win windowInfo, drawn []Node) {
	l.refs = make(map[int]targetRef, len(drawn))
	for _, node := range drawn {
		l.refs[node.ID] = targetRef{win, node}
	}
}

func (l *labelCache) lookup(id int) (targetRef, error) {
	ref, ok := l.refs[id]
	if !ok {
		return ref, fmt.Errorf("label %d 无效，请先调用 Snapshot(use_vision=true, use_annotation=true) 获取带编号截图", id)
	}
	return ref, nil
}

func (r targetRef) checkWindow() error {
	w, err := inspectWindow(r.window.HWND)
	if err != nil || w != r.window || foregroundWindow() != w.HWND {
		return fmt.Errorf("目标窗口、位置或前台已变化，请重新观察")
	}
	x, y := r.node.Rect.Center()
	h, _, _ := procWindowFromPoint.Call(pointArgs(x, y)...)
	root, _, _ := procGetAncestor.Call(h, 2) // GA_ROOT
	if root != w.HWND {
		return fmt.Errorf("目标位置已被遮挡，请重新观察")
	}
	return nil
}

func (r targetRef) matches(n Node) bool {
	return n.Enabled && !n.Offscreen && !n.Rect.Empty() && r.node.Rect == n.Rect &&
		r.node.Role == n.Role && r.node.Name == n.Name
}

func (r targetRef) check(c *uiaClient) error { return r.withTarget(c, nil) }
func (r targetRef) semantic(c *uiaClient, action, value string) error {
	if action == "invoke" && r.node.Role != "button" || action == "set_value" && r.node.Role != "edit" {
		return fmt.Errorf("控件类型不支持此语义动作")
	}
	deadline := time.Now().Add(5 * time.Second)
	return r.withTarget(c, func(e obj) error {
		if action == "set_value" {
			password, err := e.boolProp(sElemCurrentIsPassword)
			if err != nil || password {
				return fmt.Errorf("无法确定普通输入框，拒绝写入")
			}
			action = "value"
		}
		if err := r.checkWindow(); err != nil {
			return err
		}
		// 旧请求排队或复查耗时过长时，不把动作发送给已经变化的界面。
		if time.Now().After(deadline) {
			return fmt.Errorf("目标复查超时，未发送动作")
		}
		if err := checkLease(); err != nil {
			return err
		}
		markSent()
		return actOn(e, action, value)
	})
}

// withTarget：在 UIA 线程上取落点元素并复查身份（见 kinship.go），通过后才交给 act。
// 执行后窗口可能已关闭，不重复操作。
func (r targetRef) withTarget(c *uiaClient, act func(obj) error) error {
	if err := r.checkWindow(); err != nil {
		return err
	}
	x, y := r.node.Rect.Center()
	err := c.do(func() error {
		e, err := c.auto.elementAt(x, y)
		if err != nil {
			return err
		}
		defer e.release()
		fresh, err := e.updatedCache(c.cacheElem)
		if err != nil {
			return err
		}
		defer fresh.release()
		target, landed, err := c.resolveAt(fresh, r.node)
		if err != nil {
			return err
		}
		if target == 0 {
			return fmt.Errorf("目标控件已变化或不可用：落点 (%d,%d) 上是 %s，不是目标 %s，请重新观察", x, y, landed, describe(r.node))
		}
		if target != fresh {
			defer target.release()
		}
		if r.node.runtimeID != "" && elementRuntimeID(target) != r.node.runtimeID {
			return fmt.Errorf("目标身份已变化，请重新 Observe")
		}
		if act != nil {
			return act(target)
		}
		return nil
	})
	if err != nil || act != nil {
		return err
	}
	return r.checkWindow()
}

// toolWindow 的候选里最小化的窗口不参与：截到的是空白，也没法操作。
func minimizedWindow(w windowInfo) bool {
	iconic, _, _ := procIsIconic.Call(w.HWND)
	return iconic != 0
}

// visibleTitles：给「只匹配到最小化窗口」的报错附上当前可见的窗口标题，省得模型再猜一轮。
func visibleTitles(skip uintptr, limit int) string {
	var titles []string
	for _, w := range listWindows() {
		if w.HWND == skip || minimizedWindow(w) || w.Rect.width() <= 0 || w.Rect.height() <= 0 {
			continue
		}
		titles = append(titles, fmt.Sprintf("%q", truncate(w.Title, 40)))
		if len(titles) >= limit {
			break
		}
	}
	return strings.Join(titles, "、")
}

func (s *probeServer) checkedLabel(id int) (targetRef, error) {
	if err := s.labels.frame.current(s.ownerKey()); err != nil {
		return targetRef{}, err
	}
	ref, err := s.labels.lookup(id)
	if err != nil {
		return ref, err
	}
	c, err := s.client()
	if err != nil {
		return ref, err
	}
	return ref, ref.check(c)
}

func checkInputFocus(c *uiaClient, ref targetRef) error {
	n, err := c.focusedNode()
	if err != nil {
		return err
	}
	if !ref.matches(n) || foregroundWindow() != ref.window.HWND {
		return fmt.Errorf("点击后输入焦点已变化，停止输入")
	}
	return nil
}
