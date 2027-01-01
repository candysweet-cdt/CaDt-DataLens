//go:build windows

package engine

// normalize.go：参数归一化与错误示例。三个模型实测里有一类失败与界面无关——
// 模型理解了意图，只是书写形式和接口不完全一致：after 写成条件名或 JSON 字符串、
// 坐标拆成 x 和 y、文本是数字、枚举值带大小写。
// 这里只收敛无歧义的书写差异；目标、权限和写入内容本身一律不猜。

import (
	"encoding/json"
	"strconv"
	"strings"
)

// booleanKeys 是声明为布尔的参数；模型把布尔写成 "true" 时在这里转成真布尔。
var booleanKeys = map[string]bool{
	"exact": true, "regex": true, "any_match": true, "native_buttons": true, "clear": true,
	"press_enter": true, "verify_value": true, "use_vision": true, "use_annotation": true,
	"use_ui_tree": true, "include_offscreen": true, "include_actions": true, "vision_if_empty": true,
	"changes_only": true, "form_controls": true, "drag": true, "press_ctrl": true, "use_dom": true,
}

// enumKeys 是取值固定的字符串参数，统一成小写去空白。
var enumKeys = []string{"action", "mode", "intent", "button", "direction", "type", "caret_position", "observe", "wait", "source", "when", "condition"}

func normalizeFlat(fields map[string]any) {
	for key, value := range fields {
		text, isText := value.(string)
		if !isText {
			continue
		}
		trimmed := strings.TrimSpace(text)
		if booleanKeys[key] && (strings.EqualFold(trimmed, "true") || strings.EqualFold(trimmed, "false")) {
			fields[key] = strings.EqualFold(trimmed, "true")
			continue
		}
		for _, enum := range enumKeys {
			if key == enum {
				fields[key] = strings.ToLower(trimmed)
			}
		}
	}
	if n, ok := fields["text"].(float64); ok {
		fields["text"] = strconv.FormatFloat(n, 'f', -1, 64)
	}
	// 只有候选列表、没写 condition：按 any_of 理解。
	if fields["condition"] == nil {
		if list, ok := fields["any_of"].([]any); ok && len(list) > 0 {
			fields["condition"] = "any_of"
		}
	}
}

// 只清理只读模式下无效的占位字段。不得全局删除零值：写操作的 nth=0 指向首项，
// verify 决定是否回读；真实游标、快照和窗口引用也不能静默改为实时查询。
func normalizeReadArgs(name string, args map[string]any) {
	switch name {
	case "Observe":
		for _, key := range []string{"cursor", "relocate"} {
			if text, ok := args[key].(string); ok && strings.TrimSpace(text) == "" {
				delete(args, key)
			}
		}
		if args["vision_if_empty"] == false {
			delete(args, "vision_if_empty")
		}
		if args["cursor"] != nil || args["relocate"] != nil || args["vision_if_empty"] != nil {
			return
		}
	case "Find":
		if workerMutation(name, args) {
			return
		}
		// list 只列候选，不执行动作或验证。正数快照仍须通过有效期和同窗校验。
		delete(args, "verify")
		for _, key := range []string{"snapshot_id", "nth", "max_age_ms"} {
			if n, ok := intArgOK(args, key); ok && n == 0 {
				delete(args, key)
			}
		}
		if args["after"] != nil && args["after"] != "none" || args["snapshot_id"] != nil {
			return
		}
	case "AppRead":
		switch args["operation"] {
		case nil, "capabilities", "controls", "folder", "tabs":
			delete(args, "range")
			delete(args, "max_chars")
		case "range":
			delete(args, "max_chars")
		case "page":
			delete(args, "range")
		}
		return
	default:
		return
	}
	// 旧版帮助把 Foreground 写得像枚举值。仅在普通文本查询兼容这个精确拼写，
	// 其余标题正则（含 ^Foreground$）、截图、显式绑定和写操作都不改目标。
	if args["window"] == "Foreground" {
		delete(args, "window")
	}
}

func normalizeArgs(name string, args map[string]any) {
	normalizeFlat(args)
	normalizeReadArgs(name, args)
	if raw, ok := args["after"].(string); ok && supportsAfter(name) {
		trimmed := strings.TrimSpace(raw)
		if strings.HasPrefix(trimmed, "{") {
			var obj map[string]any
			if json.Unmarshal([]byte(trimmed), &obj) == nil {
				args["after"] = obj
			}
		} else if cond, err := normalizeWaitCondition(trimmed); err == nil && cond != "any_of" {
			// 把等待条件名直接写在 after 里：按等待处理。
			args["after"] = map[string]any{"wait": cond}
		}
	}
	if after, ok := args["after"].(map[string]any); ok {
		normalizeFlat(after)
	}
	if steps, ok := args["actions"].([]any); ok {
		for _, raw := range steps {
			if step, ok := raw.(map[string]any); ok {
				normalizeFlat(step)
				for _, nested := range []string{"verify", "wait_for"} {
					if m, ok := step[nested].(map[string]any); ok {
						normalizeFlat(m)
					}
				}
				if list, ok := step["any_of"].([]any); ok {
					for _, sub := range list {
						if m, ok := sub.(map[string]any); ok {
							normalizeFlat(m)
						}
					}
				}
			}
		}
	}
	if list, ok := args["any_of"].([]any); ok {
		for _, raw := range list {
			if m, ok := raw.(map[string]any); ok {
				normalizeFlat(m)
			}
		}
	}
	// 坐标拆成 x、y 两个数：合成 loc。
	if args["loc"] == nil {
		other := false
		for _, key := range []string{"label", "ref", "image_loc", "relative_loc", "from_loc"} {
			if args[key] != nil {
				other = true
			}
		}
		x, okX := toInt(args["x"])
		y, okY := toInt(args["y"])
		if !other && okX && okY && (args["x"] != nil && args["y"] != nil) {
			args["loc"] = []any{float64(x), float64(y)}
			delete(args, "x")
			delete(args, "y")
		}
	}
}

// examples 是每个工具的最小正确调用。只在参数类错误之后附带，省得模型靠猜。
var examples = map[string]string{
	"Click":       `{"loc":[100,200]}、{"ref":"e…"}、{"image_loc":[100,200]} 或 {"window":"win@...","label":3}（当前快照的唯一编号）`,
	"Type":        `{"text":"内容","query":"输入框名称"}、{"text":"内容","clear":true,"loc":[100,200]} 或 {"secret":"cred_1"}`,
	"Scroll":      `{"direction":"down","wheel_times":3} 或 {"mode":"until_visible","target":"错误日志"}`,
	"Move":        `{"loc":[100,200]} 或 {"loc":[300,400],"drag":true}`,
	"Find":        `{"query":"保存","action":"list"}（只读，不传 verify、nth；max_age_ms 与 snapshot_id 二选一）`,
	"AppRead":     `{"window":"标题","operation":"capabilities"}（仅 page 用 max_chars，仅 range 用 range）`,
	"Snapshot":    `{"use_vision":true,"scope":"auto"}`,
	"Observe":     `{"intent":"auto"} 或 {"intent":"detail","query":"日志"}`,
	"WaitFor":     `{"condition":"text_exists","text":"登录成功"} 或 {"condition":"title_contains","text":"首页"}`,
	"Wait":        `{"duration":2}`,
	"Shortcut":    `{"shortcut":"ctrl+a"}`,
	"App":         `{"mode":"ensure","name":"Google Chrome"}、{"mode":"switch","name":"Google Chrome"} 或 {"mode":"navigate","name":"chrome","url":"https://example.com"}`,
	"Screenshot":  `{} 或 {"window":"标题"}`,
	"Scrape":      `{"use_dom":true}`,
	"Clipboard":   `{"mode":"get"} 或 {"mode":"set","text":"内容"}`,
	"MultiSelect": `{"locs":[[10,20],[30,40]]}`,
	"MultiEdit":   `{"locs":[[10,20,"内容"],[30,40,"内容"]]}`,
	"Act":         `{"action":"invoke","query":"按钮全名","window":"标题"} 或 {"action":"set_value","query":"输入框名称","text":"内容","window":"标题"}；按坐标点击用 Click 或 Find(action=click)`,
	"Batch":       `{"window":"标题","actions":[{"action":"invoke","query":"保存"}]}`,
	"Verify":      `{"window":"标题","query":"控件名称","condition":"enabled"}`,
}

const afterExample = `"after":{"wait":"ui_stable"}、"after":{"observe":"controls"} 或 "after":{"wait":"text_exists","text":"完成","observe":"changes"}`

func exampleFor(name, text string) string {
	switch {
	case strings.Contains(text, "安全提供凭据"):
		// 凭据类错误只给 secret 的写法：带 loc 的通用示例等于教模型绕过受保护字段。
		return `{"secret":"cred_1"} 或 {"secret":"cred_1","protected":2}`
	case strings.Contains(text, "timeout_ms"):
		return `"after":{"wait":"ui_stable","timeout_ms":500}`
	case strings.Contains(text, "native_buttons"):
		return `{"window":"标题","native_buttons":true}`
	case strings.Contains(text, "after"):
		return afterExample
	case strings.Contains(text, "any_of") || strings.Contains(text, "子条件"):
		return `{"condition":"any_of","any_of":[{"condition":"text_exists","text":"登录成功"},{"condition":"title_contains","text":"首页"}]}`
	}
	return examples[name]
}
