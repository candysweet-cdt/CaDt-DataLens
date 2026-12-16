//go:build windows

package engine

// form_inventory.go：表单概览只给出四类控件，不签发编号或复用历史树。
// HWND 用于定位，只有标准推按钮直接取标题。编辑框不通过窗口标题或 Value 读取内容。
import (
	"fmt"
	"strings"
	"time"
	"unsafe"
)

const maxFormProbes = 32

type formScan struct {
	identify bool
	rows     []Node
	pending  []int
	fallback bool
}

func formRoute(class string, style uint32) string {
	kind := style & 15
	switch {
	case class == "button" || strings.HasPrefix(class, "windowsforms10.button."):
		switch kind {
		case 0, 1:
			return "caption"
		case 7: // group box，子窗口另行枚举
			return "skip"
		case 2, 3, 4, 5, 6, 9, 11: // BS_OWNERDRAW 无法区分 WinForms Button / CheckBox / RadioButton
			return "probe"
		}
	case class == "edit" || strings.HasPrefix(class, "windowsforms10.edit."):
		return "probe"
	case class == "static" || strings.HasPrefix(class, "windowsforms10.static.") || strings.HasPrefix(class, "windowsforms10.window."):
		return "skip"
	}
	return "tree"
}

func (f *formScan) collect(h uintptr, class string, style, pid uint32) {
	visible, _, _ := procIsWindowVisible.Call(h)
	if visible == 0 || f.fallback {
		return
	}
	route := formRoute(class, style)
	// Observe 必须用 UIA 确认身份，不能凭原生标题签发引用。
	if f.identify && route == "caption" {
		route = "probe"
	}
	switch route {
	case "skip":
		return
	case "caption":
		w, err := inspectWindow(h)
		if err != nil || w.PID != pid || w.Title == "" {
			f.fallback = true
			return
		}
		enabled, _, _ := probeEnabled.Call(h)
		f.rows = append(f.rows, Node{Role: "button", Name: strings.TrimSpace(w.Title), Enabled: enabled != 0, Rect: Rect{w.Rect.Left, w.Rect.Top, w.Rect.width(), w.Rect.height()}})
	case "probe":
		if len(f.pending) >= maxFormProbes {
			f.fallback = true
			return
		}
		f.pending = append(f.pending, len(f.rows))
		f.rows = append(f.rows, Node{HWND: h})
	default:
		f.fallback = true
	}
}

// SDK UIAutomationClient.h：Toggle.CurrentToggleState 和 SelectionItem.CurrentIsSelected。
func formState(e obj, role string) string {
	switch role {
	case "checkbox":
		if p, ok := e.pattern(patToggle, &iidTogglePattern); ok {
			defer p.release()
			if v, err := p.intProp(sPatternFirst + 1); err == nil && v >= 0 && v <= 2 {
				return [...]string{"off", "on", "mixed"}[v]
			}
		}
	case "radiobutton":
		if p, ok := e.pattern(patSelectionItem, &iidSelItemPattern); ok {
			defer p.release()
			if selected, err := p.boolProp(sPatternFirst + 3); err == nil {
				if selected {
					return "on"
				}
				return "off"
			}
		}
	}
	return "unknown"
}

func formRow(e obj, n Node) (Node, bool) {
	n.Depth = 0
	switch n.Role {
	case "button":
	case "edit":
		password, err := e.boolProp(sElemCurrentIsPassword)
		if err != nil || password {
			n.Name = ""
			n.ItemStatus = "protected"
		}
		n.Value = ""
	case "checkbox", "radiobutton":
		n.ItemStatus = formState(e, n.Role)
	default:
		return Node{}, false
	}
	return n, true
}

func (c *uiaClient) formChild(win windowInfo, h uintptr) (Node, error) {
	inside, _, _ := probeIsChild.Call(win.HWND, h)
	var pid uint32
	procGetWindowThreadProcID.Call(h, uintptr(unsafe.Pointer(&pid)))
	if inside == 0 || pid != win.PID {
		return Node{}, fmt.Errorf("子窗口已变化")
	}
	e, err := c.auto.elementFromWindow(h)
	if err != nil {
		return Node{}, err
	}
	defer e.release()
	full, err := e.updatedCache(c.cacheElem)
	if err != nil || full == 0 {
		return Node{}, fmt.Errorf("控件属性不可用")
	}
	defer full.release()
	n, ok := formRow(full, c.rowCore(full, 0))
	if !ok || n.Offscreen || n.Rect.Empty() {
		return Node{}, fmt.Errorf("控件类型或位置不明")
	}
	if n.ItemStatus != "protected" {
		n.runtimeID = elementRuntimeID(full)
	}
	n.HWND = h
	return n, nil
}

func (c *uiaClient) formRows(win windowInfo, f *formScan) ([]Node, string, error) {
	if !f.fallback && len(f.rows) > 0 {
		err := c.do(func() error {
			for _, i := range f.pending {
				n, err := c.formChild(win, f.rows[i].HWND)
				if err != nil {
					return err
				}
				f.rows[i] = n
			}
			return nil
		})
		if err == nil {
			return f.rows, "HWND+UIA", nil
		}
	}
	if f.identify {
		return nil, "", fmt.Errorf("需要完整 UIA 遍历")
	}
	var rows []Node
	scan, err := c.walkTree(win.HWND, walkOpts{Lean: true}, func(e obj, n Node) (bool, error) {
		if !n.Offscreen && !n.Rect.Empty() {
			if row, ok := formRow(e, n); ok {
				rows = append(rows, row)
			}
		}
		return false, nil
	})
	if err != nil {
		return nil, "", err
	}
	if scan.Stop != "" {
		return nil, "", fmt.Errorf("表单遍历未完成 %s", scan.Stop)
	}
	return rows, "UIA tree", nil
}

func (s *probeServer) formInventory(args map[string]any) callResult {
	for key := range args {
		if key != "form_controls" && key != "window" && key != "max_age_ms" {
			return errResult("表单概览只接受 window、max_age_ms 和 form_controls")
		}
	}
	if raw, ok := args["window"]; ok {
		if _, ok := raw.(string); !ok {
			return errResult("window 必须是字符串")
		}
	}
	win, err := s.toolWindow(strArg(args, "window"))
	if err != nil {
		return errResult(err.Error())
	}
	if _, given := args["max_age_ms"]; given {
		age, err := snapshotReuseAge(args)
		if err != nil {
			return errResult(err.Error())
		}
		return s.recentForm(win, age)
	}
	f := &formScan{}
	scan := buttonScan{win: win, form: f, until: time.Now().Add(2 * time.Second)}
	if err := scan.enumerate(); err != nil {
		return errResult(err.Error())
	}
	rows, source := f.rows, "HWND"
	if f.fallback || len(rows) == 0 || len(f.pending) > 0 {
		c, err := s.client()
		if err != nil {
			return errResult(err.Error())
		}
		rows, source, err = c.formRows(win, f)
		if err != nil {
			return errResult(err.Error())
		}
	}
	if current, err := inspectWindow(win.HWND); err != nil || current != win {
		return errResult("窗口已变化，请重新查询")
	}
	return renderForm(rows, source)
}

func (r *findReuse) markChoices(win windowInfo) {
	// WinForms CheckState 从选中变成半选时可能不发事件。表单概览主动复核选择状态。
	if r.dirty != nil && r.index.window == win {
		for _, n := range r.frame.Nodes {
			if n.Role != "checkbox" && n.Role != "radiobutton" {
				continue
			}
			if n.HWND == 0 || !r.dirty.record(n.HWND, 0x800a) {
				r.clear()
				break
			}
		}
	}
}

func (s *probeServer) recentForm(win windowInfo, age time.Duration) callResult {
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	s.reuse.markChoices(win)
	snap, at, err := s.reuse.capture(c, win, age)
	if err != nil {
		return errResult(err.Error())
	}
	if snap.Stop != "" {
		return errResult("表单遍历未完成 " + snap.Stop)
	}
	source := "fresh UIA"
	if !at.IsZero() {
		source = s.reuse.note(time.Now())
	}
	var rows []Node
	for _, n := range snap.Nodes {
		switch n.Role {
		case "edit", "button", "checkbox", "radiobutton":
			if !n.Rect.Empty() {
				n.Depth = 0
				rows = append(rows, n)
			}
		}
	}
	return renderForm(rows, source)
}

func renderForm(rows []Node, source string) callResult {
	var out strings.Builder
	fmt.Fprintf(&out, "Form controls only (%s, read only, no indexes) count=%d", source, len(rows))
	for _, n := range rows {
		out.WriteByte('\n')
		out.WriteString(formatNode(n))
		if n.ItemStatus != "" {
			fmt.Fprintf(&out, " state=%s", n.ItemStatus)
		}
	}
	return textResult(out.String())
}
