//go:build windows

package engine

// find_any.go：只需一个实时样本时，由原生标题提供候选，UIA 复核。
// 不保证顺序和唯一性，不返回编号，不能据此跳过动作前的完整消歧。
import "fmt"

func verifiedButton(n, hint Node, f findOpts) bool {
	return n.Role == "button" && n.Rect == hint.Rect && f.match(n)
}

func (c *uiaClient) confirmButton(win windowInfo, hint Node, f findOpts) (Node, bool) {
	var n Node
	err := c.do(func() error {
		e, err := c.auto.elementFromWindow(hint.HWND)
		if err != nil {
			return err
		}
		defer e.release()
		cached, err := e.updatedCache(c.cacheElem)
		if err != nil || cached == 0 {
			return err
		}
		defer cached.release()
		n = c.rowCore(cached, 0)
		return nil
	})
	if err != nil || !verifiedButton(n, hint, f) {
		return Node{}, false
	}
	child, err := inspectWindow(hint.HWND)
	inside, _, _ := probeIsChild.Call(win.HWND, hint.HWND)
	return n, err == nil && inside != 0 && child.PID == win.PID
}

func (s *probeServer) findAny(win windowInfo, f findOpts) callResult {
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	f.Max = 1
	var n Node
	var confirmed bool
	if hints, err := nativeButtons(win, f); err == nil && len(hints) == 1 {
		n, confirmed = c.confirmButton(win, hints[0], f)
	}
	source := "native+UIA"
	if !confirmed {
		source = "UIA"
		hits, scan, err := c.find(win.HWND, walkOpts{}, f)
		if err != nil {
			return errResult(err.Error())
		}
		if len(hits) == 0 {
			if scan.Stop != "" {
				return errResult("Find truncated: " + scan.Stop)
			}
			return textResult(fmt.Sprintf("No interactive element matches %q", f.Name))
		}
		n = hits[0]
	}
	if current, err := inspectWindow(win.HWND); err != nil || current != win {
		return errResult("窗口已变化，请重新查询")
	}
	x, y := n.Rect.Center()
	return textResult(fmt.Sprintf("One sample (%s, uniqueness not checked): %q <%s> at (%d,%d)", source, n.Name, n.Role, x, y))
}
