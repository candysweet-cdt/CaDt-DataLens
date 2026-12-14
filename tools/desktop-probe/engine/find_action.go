//go:build windows

package engine

// find_action.go：Find 在选定唯一目标之后的动作段（click / type / invoke / set_value）。
// 物理点击之前先过组合单元格检查：行、单元格里并排放着多个按钮时，点中心可能落在
// 「删除」上。语义动作直接作用在元素上，不受影响。

import "fmt"

func (s *probeServer) actOnMatch(c *uiaClient, win windowInfo, target Node, args map[string]any, action string, verify *waitForOpts) callResult {
	if workerActive.Load() && foregroundWindow() != win.HWND {
		return errResult("Find 写操作要求目标已在前台")
	}
	if err := ensureForeground(win.HWND); err != nil {
		return errResult(err.Error())
	}
	ref := targetRef{win, target}
	if action == "invoke" || action == "set_value" {
		if err := ref.semantic(c, action, strArg(args, "text")); err != nil {
			return errResult(err.Error())
		}
		return verifyAction(c, win, verify, fmt.Sprintf("UIA %s accepted for %q", action, target.Name))
	}
	if guard := s.guardCombo(c, win, target); guard != nil {
		return *guard
	}
	if err := ref.check(c); err != nil {
		return errResult(err.Error())
	}
	x, y := target.Rect.Center()
	if err := mouseClick(x, y, "left"); err != nil {
		return errResult("点击失败：" + err.Error())
	}
	at := located{x: x, y: y, kind: "query", target: &ref}
	if action == "type" {
		return s.typeInto(c, win, at, map[string]any{"text": strArg(args, "text")}, strArg(args, "text"),
			fmt.Sprintf("Typed into %q (clicked %d,%d)", target.Name, x, y))
	}
	return verifyAction(c, win, verify, s.clickReceipt(x, y, at, fmt.Sprintf("Clicked %q at (%d,%d)", target.Name, x, y)))
}

// clickReceipt 给点击回执补上落点上的元素，让模型看见自己点中了什么（实机反馈：点进单元格却
// 只看到 parent 名时，模型要再截一张 1:1 的图才找准按钮）。元素说明跟在动作后面。
func (s *probeServer) clickReceipt(x, y int32, at located, text string) string {
	note := at.via
	if c, err := s.client(); err == nil {
		if n, err := c.hitRow(screenPoint{x, y}); err == nil && n.Role != "" && n.Role != "unknown" {
			text += " → " + describe(n)
		}
	}
	return note + text
}
