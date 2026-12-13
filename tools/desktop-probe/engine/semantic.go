//go:build windows

package engine

// semantic.go：Act、Verify 和 Batch 统一参数与目标定位。引用和名称二选一。
// 先检查全部语法和引用，再按当前前台实时定位。仅缺少 Invoke 时允许复查后点击。
import (
	"fmt"
	"strings"
)

func stepSchema() map[string]any {
	s := objSchema(map[string]any{
		"query":     strProp("Exact unique accessible name. Omit when using ref."),
		"ref":       strProp("Observe control reference, instead of query."),
		"action":    strProp("invoke, set_value, check, uncheck, select, expand, collapse or verify. A button without InvokePattern may be clicked after identity revalidation. State changes are read back."),
		"text":      strProp("Required only for set_value or value_equals. Never use for passwords."),
		"condition": strProp("For verify: enabled, value_equals, checked, unchecked, selected, expanded or collapsed."),
		"verify":    verifySchema(),
		"wait_for":  verifySchema(),
		"when":      strProp("Guard on guard_ref or this target before mutation: checked, unchecked, selected, expanded or collapsed. False skips this step; unknown stops."),
		"guard_ref": strProp("Optional other Observe ref to read for when, e.g. invoke only when a checkbox is checked."),
	}, []string{"action"})
	s["additionalProperties"] = false
	s["oneOf"] = []any{map[string]any{"required": []string{"query"}}, map[string]any{"required": []string{"ref"}}}
	return s
}

func semanticSchema(readOnly bool) map[string]any {
	s := stepSchema()
	props := s["properties"].(map[string]any)
	props["window"] = strProp("Unique foreground window title regex.")
	s["required"] = []string{"window", "action"}
	if readOnly {
		delete(props, "when")
		delete(props, "guard_ref")
		delete(props, "wait_for")
		delete(props, "action")
		delete(props, "verify")
		s["required"] = []string{"window", "condition"}
	} else {
		props["after"] = afterProp()
	}
	return s
}

func (s *probeServer) toolSemantic(args map[string]any, readOnly bool) callResult {
	step := map[string]any{}
	batch := map[string]any{"window": args["window"], "actions": []any{step}}
	for k, v := range args {
		if k == "after" && !readOnly {
			batch[k] = v
			continue
		}
		if k == "window" {
			continue
		}
		if readOnly && (k == "action" || k == "verify") {
			return errResult("Verify 只接受只读条件")
		}
		step[k] = v
	}
	if readOnly {
		step["action"] = "verify"
	}
	// 单动作入口不能通过 Batch 的内部转发获得额外工具权限。
	if _, err := parseStep(step); err != nil {
		return errResult(err.Error())
	}
	return s.toolBatch(batch)
}

func parseStep(m map[string]any) (batchStep, error) {
	var out batchStep
	for key, v := range m {
		switch key {
		case "action", "query", "ref", "text", "condition", "when", "guard_ref":
			raw, ok := v.(string)
			if !ok || strings.ContainsRune(raw, 0) || (key != "text" && strings.TrimSpace(raw) == "") {
				return out, fmt.Errorf("无效的 %s", key)
			}
		case "verify", "wait_for":
			if v == nil {
				return out, fmt.Errorf("verify 不能为空")
			}
		default:
			return out, fmt.Errorf("未知字段 %q", key)
		}
	}
	out.query = strings.TrimSpace(strArg(m, "query"))
	out.ref = strArg(m, "ref")
	if (out.query == "") == (out.ref == "") {
		return out, fmt.Errorf("query 和 ref 必须提供且只能提供一个")
	}
	out.action = strArg(m, "action")
	out.condition = strArg(m, "condition")
	if out.action != "verify" && out.condition != "" {
		return out, fmt.Errorf("condition 仅用于 verify")
	}
	switch out.action {
	case "invoke":
	case "set_value":
		out.condition = "value_equals"
	case "check":
		out.condition = "checked"
	case "uncheck":
		out.condition = "unchecked"
	case "select":
		out.condition = "selected"
	case "expand":
		out.condition = "expanded"
	case "collapse":
		out.condition = "collapsed"
	case "verify":
		if m["verify"] != nil {
			return out, fmt.Errorf("不能嵌套验证")
		}
		switch out.condition {
		case "enabled", "checked", "unchecked", "selected", "expanded", "collapsed", "value_equals":
		default:
			return out, fmt.Errorf("未知验证条件")
		}
	default:
		return out, fmt.Errorf("未知语义动作")
	}
	var given bool
	out.text, given = m["text"].(string)
	if given != (out.condition == "value_equals") {
		return out, fmt.Errorf("只有 set_value 或 value_equals 必须提供 text")
	}
	var err error
	if out.action == "verify" && (m["when"] != nil || m["wait_for"] != nil) {
		return out, fmt.Errorf("verify 不允许条件跳过或等待")
	}
	out.when = strArg(m, "when")
	out.guard = strArg(m, "guard_ref")
	switch out.when {
	case "":
		if out.guard != "" {
			return out, fmt.Errorf("guard_ref 需要 when")
		}
	case "checked", "unchecked":
		if out.guard == "" && out.action != "check" && out.action != "uncheck" {
			return out, fmt.Errorf("when 需要复选框动作")
		}
	case "expanded", "collapsed":
		if out.guard == "" && out.action != "expand" && out.action != "collapse" {
			return out, fmt.Errorf("when 需要展开或折叠动作")
		}
	case "selected":
		if out.guard == "" && out.action != "select" {
			return out, fmt.Errorf("when 需要选择动作")
		}
	default:
		return out, fmt.Errorf("无效的 when 条件")
	}
	out.wait, err = parseVerify(m["wait_for"])
	if err != nil {
		return out, fmt.Errorf("wait_for: %w", err)
	}
	out.verify, err = parseVerify(m["verify"])
	return out, err
}

func (step batchStep) supports(role string) bool {
	if step.action == "click" {
		return true
	}
	switch step.condition {
	case "enabled":
		return true
	case "value_equals":
		return role == "edit"
	case "checked", "unchecked":
		return role == "checkbox"
	case "selected":
		return role == "radiobutton" || role == "listitem" || role == "tabitem" || role == "treeitem" || role == "dataitem"
	case "expanded", "collapsed":
		return role == "combobox" || role == "treeitem" || role == "menuitem" || role == "splitbutton"
	default:
		return step.action == "invoke" && role == "button"
	}
}

func (s *probeServer) resolveStep(c *uiaClient, win windowInfo, step batchStep) (targetRef, error) {
	if step.ref != "" {
		return s.refs.resolve(c, win, step.ref)
	}
	hits, scan, err := c.find(win.HWND, walkOpts{}, findOpts{Name: step.query, Exact: true, Interactive: true, Max: 2})
	if len(hits) > 1 {
		return targetRef{}, errAmbiguous
	}
	if err == nil && scan.Stop == "" && len(hits) == 0 {
		return targetRef{}, errMissing
	}
	if err != nil || scan.Stop != "" || len(hits) != 1 {
		return targetRef{}, fmt.Errorf("未找到唯一可操作目标或查找不完整")
	}
	return targetRef{win, hits[0]}, nil
}
