//go:build windows

package engine

// 批次内的短流程只允许声明式动作。命名引用只能来自本批次已完成的 bind。
import (
	"fmt"
	"maps"
	"regexp"
	"strings"
	"time"
)

var slotName = regexp.MustCompile(`^\$[a-zA-Z][a-zA-Z0-9_]{0,23}$`)

func parseFlowStep(m map[string]any, slots map[string]bool) (batchStep, error) {
	var step batchStep
	step.action = strArg(m, "action")
	switch step.action {
	case "wait":
		for k := range m {
			switch k {
			case "action", "condition", "timeout", "text", "source", "any_of":
			default:
				return step, fmt.Errorf("未知等待字段 %s", k)
			}
		}
		opts, err := parseSmartWait(m)
		if err != nil {
			return step, err
		}
		if m["timeout"] == nil {
			opts.Timeout = 3
		}
		if opts.Timeout > 5 || !boundWait(opts) {
			return step, fmt.Errorf("等待条件超出原窗口或 5 秒限制")
		}
		step.wait = &opts
		return step, nil
	case "scrape":
		step.limit = 3000
		if m["max_chars"] != nil {
			step.limit = intArg(m, "max_chars")
		}
		for k := range m {
			if k != "action" && k != "max_chars" {
				return step, fmt.Errorf("未知正文参数")
			}
		}
		if step.limit < 1 || step.limit > 8000 {
			return step, fmt.Errorf("max_chars 必须为 1..8000")
		}
		return step, nil
	case "bind":
		step.slot = strArg(m, "as")
		step.query = strings.TrimSpace(strArg(m, "query"))
		if len(m) != 3 || step.query == "" || !slotName.MatchString(step.slot) || slots[step.slot] {
			return step, fmt.Errorf("bind 需要唯一 query 和未使用的 $名称")
		}
		slots[step.slot] = true
		return step, nil
	}
	if step.action == "click" {
		m = maps.Clone(m)
		m["action"] = "invoke"
		parsed, err := parseStep(m)
		parsed.action = "click"
		step = parsed
		if err != nil {
			return step, err
		}
	} else {
		parsed, err := parseStep(m)
		if err != nil {
			return step, err
		}
		step = parsed
	}
	if strings.HasPrefix(step.ref, "$") && !slots[step.ref] {
		return step, fmt.Errorf("引用尚未绑定")
	}
	return step, nil
}
func boundWait(o waitForOpts) bool {
	if o.WindowName != "" {
		return false
	}
	switch o.Condition {
	case "active_window", "dialog_opened", "focused_element":
		return false
	}
	for _, sub := range o.Any {
		if !boundWait(sub) {
			return false
		}
	}
	return true
}
func bindStep(c *uiaClient, w windowInfo, query string) (targetRef, error) {
	snap, err := c.snapshot(w.HWND, walkOpts{TrackControls: true, Budget: 1500 * time.Millisecond}, false)
	if err != nil || snap.Stop != "" {
		return targetRef{}, fmt.Errorf("绑定目标遍历不完整")
	}
	var hit Node
	for _, n := range snap.Nodes {
		if n.Name != query || !interactiveNode(n) || n.ItemStatus == "protected" {
			continue
		}
		if hit.Role != "" {
			return targetRef{}, errAmbiguous
		}
		hit = n
	}
	if hit.runtimeID == "" {
		return targetRef{}, errMissing
	}
	return targetRef{w, hit}, nil
}
func (s *probeServer) flowRead(c *uiaClient, w windowInfo, step batchStep, slots map[string]targetRef) batchResult {
	switch step.action {
	case "wait":
		return batchResult{State: "verified", Detail: step.wait.Condition}
	case "scrape":
		out := s.toolScrape(map[string]any{"use_dom": true, "max_chars": float64(step.limit)}, w)
		state := "verified"
		if out.IsError {
			state = "not_sent"
		}
		return batchResult{State: state, Detail: out.Content[0].Text}
	case "bind":
		target, err := bindStep(c, w, step.query)
		if err != nil {
			return batchResult{State: "not_sent", Detail: err.Error()}
		}
		slots[step.slot] = target
		return batchResult{State: "verified", Detail: step.slot}
	}
	return batchResult{State: "not_sent"}
}
