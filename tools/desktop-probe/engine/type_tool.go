//go:build windows

package engine

// type_tool.go：Type 工具。定位方式与 Click 相同（query / ref / label / loc / image_loc），
// 都不给时输入到当前焦点。点击之后先过焦点校验，再清空、输入。
// 凭据（secret）只写进受保护的密码框，不回读、不回显；普通文本输入后回读一次，
// 对不上就在回执里提醒，不回显读到的值。回执带出实际落进的控件，点偏了一眼能看出来。

import (
	"fmt"
	"strings"
	"time"
)

func (s *probeServer) toolType(args map[string]any) callResult {
	text, hasText := args["text"].(string)
	secret := strings.TrimSpace(strArg(args, "secret"))
	if !hasText && args["secret"] == nil {
		return errResult("text 参数必填")
	}
	if args["secret"] != nil && secret == "" {
		return errResult("secret 必须是凭据引用，例如 cred_1")
	}
	if secret != "" && strings.TrimSpace(text) != "" {
		return errResult("secret 与 text 只能提供一个")
	}
	if secret != "" && boolArg(args, "verify_value") {
		return errResult("凭据不做值验证")
	}
	if secret != "" {
		if _, ok := secrets.lookup(secret); !ok {
			return secretMissing(secret)
		}
	}
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	var at located
	var win windowInfo
	var clicked bool
	switch {
	case args["query"] != nil:
		query := strings.TrimSpace(strArg(args, "query"))
		other := 0
		for _, key := range pointKeys {
			if args[key] != nil {
				other++
			}
		}
		if query == "" || other > 0 || args["protected"] != nil {
			return errResult("query 需要非空的输入框名称，不能与 loc/label/ref/image_loc/protected 并用")
		}
		at, win, err = s.focusByQuery(c, query)
	case args["protected"] != nil || secret != "" && !anyPointKey(args):
		// 凭据默认落在唯一的受保护密码框上；有多个时必须指明序号。
		ordinal, ok := intArgOK(args, "protected")
		if args["protected"] != nil && (!ok || ordinal < 0) {
			return errResult("protected 必须是从 1 起的序号")
		}
		if secret == "" && !relaxedSecretMode.Load() {
			// 实机：模型被拒后改用 loc 把同一段明文投了出去，第一次还点偏进了账号框。
			// 这里把话说明白——指路安全入口，并记下摘要供后续拦截（见 secret.go）。
			rememberRefusedSecret(text)
			return paramError("密码这类敏感内容不要用 text 明文传，protected 仅与 secret 一起使用：明文会留在工具参数和会话记录里。" +
				"正确做法：" + secretGuidance() + "；密码框唯一时不必写 protected，有多个时加 protected=序号。不要改用 loc 或坐标去输同一段明文")
		}
		at, win, err = s.focusProtected(c, ordinal)
		clicked = true
	default:
		at, _, err = s.locate(args)
		if err == nil && at.kind != "" {
			if win, err = inspectWindow(foregroundWindow()); err == nil {
				clicked = true
				at.armVisual()
				if err = mouseClick(at.x, at.y, "left"); err != nil {
					err = fmt.Errorf("点击失败：%w", err)
				}
			}
		}
	}
	if err != nil {
		return errResult(err.Error())
	}
	success := "Typed into the focused control"
	if clicked {
		success = fmt.Sprintf("Typed at (%d,%d)", at.x, at.y)
	}
	return s.typeInto(c, win, at, args, text, success)
}

func anyPointKey(args map[string]any) bool {
	for _, key := range pointKeys {
		if args[key] != nil {
			return true
		}
	}
	return false
}

// focusRejected：焦点没有落进输入框。带上明确的类别，前端按 focus_mismatch 给出换做法的建议
// （「输入已发送，焦点变化」那一条已经发出按键，回执会按发送过的失败记成结果不明）。
func focusRejected(reason string) callResult {
	res := errResult(reason)
	res.code = "focus_mismatch"
	return res
}

// focusProtected：定位窗口里的受保护密码框并点击。只有一个时不要求序号；多个时必须指明。
func (s *probeServer) focusProtected(c *uiaClient, ordinal int) (located, windowInfo, error) {
	win, err := inspectWindow(foregroundWindow())
	if err != nil {
		return located{}, win, err
	}
	fields, err := c.protectedFields(win)
	if err != nil {
		return located{}, win, err
	}
	if len(fields) == 0 {
		return located{}, win, fmt.Errorf("未找到受保护的密码框；用 Observe 核对输入框")
	}
	if ordinal == 0 {
		if len(fields) > 1 {
			return located{}, win, fmt.Errorf("当前窗口有 %d 个受保护输入框，不唯一；用 protected=序号指定：%s", len(fields), protectedCandidates(fields))
		}
		ordinal = 1
	}
	if ordinal < 1 || ordinal > len(fields) {
		return located{}, win, fmt.Errorf("protected=%d 超出范围：当前窗口共 %d 个受保护输入框", ordinal, len(fields))
	}
	x, y := fields[ordinal-1].Rect.Center()
	if err := mouseClick(x, y, "left"); err != nil {
		return located{}, win, fmt.Errorf("点击失败：%w", err)
	}
	return located{x: x, y: y, kind: "protected"}, win, nil
}

func protectedCandidates(fields []Node) string {
	var b strings.Builder
	for i, f := range fields {
		x, y := f.Rect.Center()
		fmt.Fprintf(&b, "\n  edit protected #%d center=(%d,%d)", i+1, x, y)
	}
	return b.String()
}

// protectedFields 按界面顺序收集可见的受保护输入框，最多 16 个。只读受保护属性，不读值。
func (c *uiaClient) protectedFields(win windowInfo) ([]Node, error) {
	var fields []Node
	scan, err := c.walkTree(win.HWND, walkOpts{Lean: true, Done: func() bool { return len(fields) >= 16 }}, func(e obj, n Node) (bool, error) {
		if n.Role == "edit" && !n.Offscreen && !n.Rect.Empty() {
			if password, err := e.boolProp(sElemCurrentIsPassword); err == nil && password {
				n.ItemStatus = "protected"
				fields = append(fields, n)
			}
		}
		return false, nil
	})
	if err != nil {
		return nil, err
	}
	if scan.Stop != "" && len(fields) < 16 {
		return nil, fmt.Errorf("密码框查找不完整")
	}
	return fields, nil
}

func secretMissing(ref string) callResult {
	offered := secrets.catalog()
	if offered == "" {
		offered = "无"
	}
	res := errResult(fmt.Sprintf("凭据 %s 不存在或已过期（当前可用：%s）。请用户在「桌面控制」页面点「安全提供凭据」，不要向用户索要明文", ref, offered))
	res.code = "secret_mismatch"
	return res
}

// typeInto：落点已经点击完成，确认焦点之后才清空和输入。success 是成功时的回执。
func (s *probeServer) typeInto(c *uiaClient, win windowInfo, at located, args map[string]any, text, success string) callResult {
	point := screenPoint{at.x, at.y}
	mode := writeText
	if args["secret"] != nil {
		mode = writeSecret
	}
	var fact focusFact
	var verdict focusVerdict
	if at.kind == "" {
		// 没有落点：模型明确要求输入到当前焦点，只读取受保护属性，不做落点拦截。
		var err error
		if fact, err = c.focusFactOf(); err != nil {
			return focusRejected("无法确认输入焦点，未输入")
		}
		verdict = focusVerdict{accept: true, certain: true}
	} else {
		var err error
		if fact, verdict, err = c.focusCheck(win, point); err != nil {
			return focusRejected("无法确认输入焦点，未输入")
		}
	}
	if !verdict.accept {
		return focusRejected(verdict.reason)
	}
	if err := secretAllowed(mode, fact.password, fact.passwordOK, secrets.count()); err != nil {
		res := errResult(err.Error())
		res.code = "secret_mismatch"
		return res
	}
	if mode == writeText && text != "" && !fact.password && !relaxedSecretMode.Load() && secretRefusedRecently(text) {
		// 刚被拒的密码明文现在要进一个不是密码框的控件：一个字都不发。
		res := errResult(fmt.Sprintf("没有输入：这次的内容与刚才被拒的密码明文相同，而当前焦点是 %s，不是密码框。"+
			"密码只应写进密码框：重新 Observe 找到标 protected 的输入框；%s；有多个密码框时加 protected=序号",
			describe(fact.focus), secretGuidance()))
		res.code = "secret_mismatch"
		return res
	}
	note := at.via
	if mode == writeText && fact.password && !relaxedSecretMode.Load() {
		// 用户没有安全提供过凭据时保持兼容，但要把代价说清楚。
		note += "warning: 明文写入了密码框，它会留在工具参数与会话记录里；更稳妥的做法是" + secretGuidance() + "；"
	}
	switch strings.ToLower(strings.TrimSpace(strArg(args, "caret_position"))) {
	case "start":
		if err := sendKeyChord("home"); err != nil {
			return errResult(err.Error())
		}
	case "end":
		if err := sendKeyChord("end"); err != nil {
			return errResult(err.Error())
		}
	}
	if boolArg(args, "clear") {
		if err := clearFocusedField(); err != nil {
			return errResult("清空失败：" + err.Error())
		}
	}
	value := text
	if mode == writeSecret {
		item, _ := secrets.lookup(strArg(args, "secret"))
		value = item.value
	}
	if value != "" {
		if err := typeText(value); err != nil {
			return errResult("输入失败：" + err.Error())
		}
	}
	if mode == writeSecret {
		return textResult(note + fmt.Sprintf("Typed %s into protected field (%d,%d)", strings.TrimSpace(strArg(args, "secret")), at.x, at.y))
	}
	if text != "" {
		after, err := c.focusedRow()
		if err != nil || !sameFocus(fact.focus, after, point) {
			reason := "输入已发送，焦点变化，未提交；原焦点 " + controlStateLabel(fact)
			if err == nil {
				reason += "，现值 " + describe(after)
			}
			return focusRejected(reason)
		}
	}
	if boolArg(args, "verify_value") {
		// 先等输入落定再核对：长文本紧跟着读会只读到一半。
		c.awaitFocusedValue(text, 1200*time.Millisecond)
		if err := c.verifyFocused(text); err != nil {
			if fresh, ferr := c.focusFactOf(); ferr == nil {
				fact = fresh
			}
			return errResult(fmt.Sprintf("%v；焦点控件 %s", err, controlStateLabel(fact)))
		}
		res := textResult(note + success)
		res.verified = true
		return res
	}
	if text != "" {
		// 默认回读一次：对不上只提醒，不改判成败（有些控件会自动格式化输入内容）。
		if current, ok := c.awaitFocusedValue(text, time.Second); ok {
			if strings.TrimSpace(current) != strings.TrimSpace(text) {
				note += readbackNote(fact)
			}
		} else if !fact.password {
			note += "warning: 未能回读核对（焦点控件 " + controlStateLabel(fact) + "）；"
		}
	}
	if boolArg(args, "press_enter") {
		if err := sendKeyChord("enter"); err != nil {
			return errResult(err.Error())
		}
	}
	if !verdict.certain && verdict.reason != "" {
		success += "；" + verdict.reason
	} else {
		// 报出实际落进的那个控件：按坐标输入点偏一行时，模型不必再截图就能发现填错了地方。
		success += " → " + focusLabel(fact)
	}
	return textResult(note + success)
}

// focusLabel：输入实际落到的控件。受保护的输入框不返回名称。
func focusLabel(fact focusFact) string {
	if fact.password {
		return "edit protected（密码框）"
	}
	return describe(fact.focus)
}

// controlStateLabel：焦点控件的类型与可编辑状态（能不能写、能不能回读 ValuePattern）。
func controlStateLabel(fact focusFact) string {
	if fact.password {
		return focusLabel(fact)
	}
	if fact.writable {
		return focusLabel(fact) + "（类型 " + fact.focus.Role + "，可编辑，可回读）"
	}
	return focusLabel(fact) + "（类型 " + fact.focus.Role + "，不可写：无 ValuePattern 或只读，无法回读核对）"
}

// readbackNote：输入后回读不一致时的提醒。写明焦点控件的类型与可编辑状态，
// 让模型能区分「填错控件」与「控件不支持回读 / 自行改写了内容」。
func readbackNote(fact focusFact) string {
	return "warning: 输入后读回的值与输入不一致：焦点控件是 " + controlStateLabel(fact) +
		"，可能填错了输入框或被控件改写内容；请核对落点（改用 Type(query=…) 或 Observe 查看）；"
}

// focusByQuery：按确切名称找到唯一的输入框，点击并复查后返回落点。
func (s *probeServer) focusByQuery(c *uiaClient, query string) (located, windowInfo, error) {
	win, err := inspectWindow(foregroundWindow())
	if err != nil {
		return located{}, win, err
	}
	hits, scan, err := c.find(win.HWND, walkOpts{}, findOpts{Name: query, Exact: true, Interactive: true, Role: "edit", Max: 2})
	if err != nil || scan.Stop != "" {
		return located{}, win, fmt.Errorf("查找输入框 %q 不完整", query)
	}
	switch {
	case len(hits) == 0:
		return located{}, win, fmt.Errorf("未找到名为 %q 的可编辑控件；用 Observe 查看输入框的确切名称，或改用 ref", query)
	case len(hits) > 1:
		return located{}, win, fmt.Errorf("有 %d 个名为 %q 的输入框，不唯一；用 Observe 取得引用后改用 ref", len(hits), query)
	}
	ref := targetRef{win, hits[0]}
	if err = ref.check(c); err != nil {
		return located{}, win, err
	}
	x, y := ref.node.Rect.Center()
	if err = mouseClick(x, y, "left"); err != nil {
		return located{}, win, fmt.Errorf("点击失败：%w", err)
	}
	return located{x: x, y: y, kind: "query", target: &ref}, win, nil
}

// focusedRow 读焦点元素及其身份。
func (c *uiaClient) focusedRow() (Node, error) {
	var n Node
	err := c.do(func() error {
		f, err := c.auto.focusedElement()
		if err != nil {
			return err
		}
		defer f.release()
		n = c.rowOf(f, 0, false)
		n.runtimeID = elementRuntimeID(f)
		return nil
	})
	return n, err
}
