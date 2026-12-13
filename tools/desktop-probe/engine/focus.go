//go:build windows

package engine

// focus.go：键盘输入的落点校验。按坐标点击之后不检查焦点，文本就会进到别的地方——
// 点偏到输入框下方，工具仍然回报“已输入”，模型以为填好了，接着提交。
// 点击之后先读焦点和落点，再决定输不输入；拒绝时告诉模型最近的输入框在哪里。
// 判定只用三类事实：焦点是不是明确的非文本控件、有没有输入框包含落点、最近的输入框有多远。

import (
	"fmt"
	"math"
	"time"
)

// textHost 是明确接收文本输入的角色。
func textHost(role string) bool { return role == "edit" || role == "combobox" }

// nonText 是焦点落上去却绝不接收文本的角色。
func nonText(role string) bool {
	switch role {
	case "button", "hyperlink", "menuitem", "listitem", "treeitem", "dataitem", "tabitem",
		"checkbox", "radiobutton", "splitbutton", "toolbar", "menubar", "titlebar", "image",
		"table", "header", "headeritem", "separator", "scrollbar", "statusbar", "appbar", "thumb", "slider":
		return true
	}
	return false
}

// describe 是给模型看的控件说明；受保护输入框不返回名称。
func describe(n Node) string {
	if n.ItemStatus == "protected" || n.Password {
		return n.Role + " protected"
	}
	if n.Name == "" {
		return n.Role
	}
	return fmt.Sprintf("%s %q", n.Role, truncate(n.Name, 60))
}

type focusFact struct {
	focus      Node
	password   bool // 焦点是受保护的密码框
	passwordOK bool // 读到了受保护属性
	writable   bool // 焦点带可写的 ValuePattern
	near       []Node
}

type focusVerdict struct {
	accept  bool
	certain bool   // 确认落在了输入框上；false 表示只是无法证伪（终端、富文本编辑器一类）
	reason  string // 拒绝原因；接受但未确认时是提醒
}

// nearFieldDistance：落点离最近的输入框不超过这个距离却不在里面，按点偏了处理。
const nearFieldDistance = 140

// offsetFrom：point 落在 rect 之外多远（按轴）。
func offsetFrom(r Rect, p screenPoint) (dx, dy int32) {
	if p.x < r.X {
		dx = p.x - r.X
	} else if p.x >= r.X+r.W {
		dx = p.x - (r.X + r.W - 1)
	}
	if p.y < r.Y {
		dy = p.y - r.Y
	} else if p.y >= r.Y+r.H {
		dy = p.y - (r.Y + r.H - 1)
	}
	return
}

func sideOf(dx, dy int32) string {
	side := ""
	if dy < 0 {
		side = "上"
	} else if dy > 0 {
		side = "下"
	}
	if dx < 0 {
		side += "左"
	} else if dx > 0 {
		side += "右"
	}
	return side
}

func nearestField(fields []Node, p screenPoint) (nearest *Node, distance float64) {
	for i := range fields {
		if fields[i].Role != "edit" && fields[i].Role != "combobox" {
			continue
		}
		x, y := fields[i].Rect.Center()
		d := math.Hypot(float64(x-p.x), float64(y-p.y))
		if nearest == nil || d < distance {
			nearest, distance = &fields[i], d
		}
	}
	return
}

func fieldContaining(fields []Node, p screenPoint) *Node {
	for i := range fields {
		if containsRect(fields[i].Rect, Rect{X: p.x, Y: p.y, W: 1, H: 1}) {
			return &fields[i]
		}
	}
	return nil
}

func rejectReason(focus Node, p screenPoint, nearest *Node) string {
	where := fmt.Sprintf("落点 (%d,%d)", p.x, p.y)
	if nearest == nil {
		return fmt.Sprintf("没有输入：焦点在 %s 上，%s 不是输入框，附近也没有输入框。自绘编辑区请点它的中心后再试", describe(focus), where)
	}
	dx, dy := offsetFrom(nearest.Rect, p)
	x, y := nearest.Rect.Center()
	return fmt.Sprintf("没有输入：焦点在 %s 上，%s 不在输入框内。最近的输入框是 %s（中心 %d,%d，落点在其%s约 %d 像素）。改用 Type(query=…)、Type(ref=…) 或点击它的中心",
		describe(focus), where, describe(*nearest), x, y, sideOf(dx, dy), max(abs32(dx), abs32(dy)))
}

func abs32(v int32) int32 {
	if v < 0 {
		return -v
	}
	return v
}

func judgeFocus(f focusFact, p screenPoint) focusVerdict {
	role := f.focus.Role
	switch {
	case textHost(role) || f.writable:
		return focusVerdict{accept: true, certain: true}
	case nonText(role):
		nearest, _ := nearestField(f.near, p)
		return focusVerdict{reason: rejectReason(f.focus, p, nearest)}
	case fieldContaining(f.near, p) != nil:
		// 焦点读数落在容器上，但落点确实在输入框里：焦点上报有延迟。
		return focusVerdict{accept: true, certain: true}
	}
	nearest, distance := nearestField(f.near, p)
	if nearest != nil && distance <= nearFieldDistance {
		return focusVerdict{reason: rejectReason(f.focus, p, nearest)}
	}
	return focusVerdict{accept: true, reason: "焦点在 " + describe(f.focus) + " 上，未能确认是输入框；请核对内容是否填对了位置"}
}

// hitRow 读落点上的元素，用在点击回执里让模型看见自己点中了什么。
func (c *uiaClient) hitRow(p screenPoint) (Node, error) {
	var n Node
	err := c.do(func() error {
		h, err := c.auto.elementAt(p.x, p.y)
		if err != nil {
			return err
		}
		defer h.release()
		n = c.rowOf(h, 0, false)
		return nil
	})
	return n, err
}

func (c *uiaClient) focusFactOf() (focusFact, error) {
	var fact focusFact
	err := c.do(func() error {
		f, err := c.auto.focusedElement()
		if err != nil {
			return err
		}
		defer f.release()
		fact.focus = c.rowOf(f, 0, false)
		fact.focus.runtimeID = elementRuntimeID(f)
		if fact.password, err = f.boolProp(sElemCurrentIsPassword); err == nil {
			fact.passwordOK = true
		}
		// IUIAutomationValuePattern：SetValue(3)、CurrentValue(4)、CurrentIsReadOnly(5)。
		if p, ok := f.pattern(patValue, &iidValuePattern); ok {
			defer p.release()
			readonly, err := p.boolProp(sPatternFirst + 2)
			fact.writable = err == nil && !readonly
		}
		return nil
	})
	return fact, err
}

// fieldsNear 收集窗口里可见的输入框。遍历不完整时返回已找到的部分。
func (c *uiaClient) fieldsNear(win windowInfo) []Node {
	var fields []Node
	c.walkTree(win.HWND, walkOpts{Lean: true, Budget: 700 * time.Millisecond, Done: func() bool { return len(fields) >= 200 }}, func(e obj, n Node) (bool, error) {
		if !n.Offscreen && !n.Rect.Empty() && (n.Role == "edit" || n.Role == "combobox") {
			fields = append(fields, n)
		}
		return false, nil
	})
	return fields
}

// focusSettle：拒绝之前给焦点上报留一点时间。点击之后立即读焦点，偶尔还是上一个控件。
const focusSettle = 120 * time.Millisecond

// focusCheck：点击之后判断能否在这个焦点上输入。焦点明确是输入框时不再遍历。
func (c *uiaClient) focusCheck(win windowInfo, p screenPoint) (focusFact, focusVerdict, error) {
	fact, verdict, err := c.focusOnce(win, p)
	if err != nil || verdict.accept {
		return fact, verdict, nil
	}
	time.Sleep(focusSettle)
	if fresh, again, err := c.focusOnce(win, p); err == nil && again.accept {
		return fresh, again, nil
	}
	return fact, verdict, nil
}

func (c *uiaClient) focusOnce(win windowInfo, p screenPoint) (focusFact, focusVerdict, error) {
	fact, err := c.focusFactOf()
	if err != nil {
		return fact, focusVerdict{}, err
	}
	if textHost(fact.focus.Role) || fact.writable {
		return fact, focusVerdict{accept: true, certain: true}, nil
	}
	fact.near = c.fieldsNear(win)
	return fact, judgeFocus(fact, p), nil
}

// focusedValue 回读焦点控件的值；受保护或读不到时返回空串和 false。
func (c *uiaClient) focusedValue() (string, bool) {
	var value string
	ok := false
	c.do(func() error {
		f, err := c.auto.focusedElement()
		if err != nil {
			return err
		}
		defer f.release()
		if protected, err := f.boolProp(sElemCurrentIsPassword); err != nil || protected {
			return nil
		}
		p, has := f.pattern(patValue, &iidValuePattern)
		if !has {
			return nil
		}
		defer p.release()
		if v, err := p.stringProp(sPatternFirst + 1); err == nil {
			value, ok = v, true
		}
		return nil
	})
	return value, ok
}

// sameFocus 判断输入之后焦点是否还在原来的控件上：身份相同，或矩形仍包含落点。
func sameFocus(before, after Node, p screenPoint) bool {
	if before.runtimeID != "" && before.runtimeID == after.runtimeID {
		return true
	}
	return !after.Rect.Empty() && containsRect(after.Rect, Rect{X: p.x, Y: p.y, W: 1, H: 1})
}
