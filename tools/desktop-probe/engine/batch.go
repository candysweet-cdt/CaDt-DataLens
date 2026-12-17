//go:build windows

package engine

// batch.go：同一前台窗口内按顺序执行有限组语义操作，支持可选的执行后条件。
// 全部参数先校验，逐步实时定位，遇错立即停；不做键鼠降级或自动重放。

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

func verifySchema() map[string]any {
	return objSchema(map[string]any{
		"condition": strProp("text_exists or element_enabled in the same window"),
		"text":      strProp("Expected UIA name substring after the action"),
		"timeout":   numProp("Seconds, default 2, max 5"),
	}, []string{"condition", "text"})
}

func batchSchema() map[string]any {
	step := stepSchema()
	return objSchema(map[string]any{
		"window":  strProp("Regex matching exactly one foreground window"),
		"actions": map[string]any{"type": "array", "items": step, "minItems": 1, "maxItems": 8},
		"after":   afterProp(),
	}, []string{"window", "actions"})
}

func parseVerify(raw any) (*waitForOpts, error) {
	if raw == nil {
		return nil, nil
	}
	v, ok := raw.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("verify 必须是对象")
	}
	for k := range v {
		if k != "condition" && k != "text" && k != "timeout" {
			return nil, fmt.Errorf("未知 verify 字段 %q", k)
		}
	}
	o := waitForOpts{Condition: strArg(v, "condition"), Text: strings.TrimSpace(strArg(v, "text")), Timeout: 2, Interval: .15}
	if v["timeout"] != nil {
		o.Timeout = floatArg(v, "timeout")
	}
	if o.Condition != "text_exists" && o.Condition != "element_enabled" || o.Text == "" || o.Timeout <= 0 || o.Timeout > 5 {
		return nil, fmt.Errorf("verify 需要 text_exists 或 element_enabled、非空 text 和 (0,5] 秒超时")
	}
	return &o, nil
}

func verifyAction(c *uiaClient, w windowInfo, o *waitForOpts, success string) callResult {
	if o == nil {
		return textResult(success)
	}
	opts := *o
	opts.bound = &w
	opts.WindowName = w.Title
	_, err := c.waitFor(opts)
	if err != nil {
		return errResult("executed=true verified=false；动作已发出，请检查状态，勿重放。" + err.Error())
	}
	r := textResult(success + " executed=true verified=true")
	r.verified = true
	return r
}

type batchStep struct {
	slot                string
	limit               int
	query, action, text string
	ref, condition      string
	guard               string
	verify              *waitForOpts
	wait                *waitForOpts
	when                string
	input               uint32
}

func parseBatch(args map[string]any) ([]batchStep, error) {
	raw, ok := args["actions"].([]any)
	for k := range args {
		if k != "actions" && k != "window" && k != "after" {
			return nil, fmt.Errorf("未知批次字段 %s", k)
		}
	}
	if v, given := args["after"]; given && v != "auto" && v != "form" && v != "changes" && v != "context" && v != "adaptive" {
		return nil, fmt.Errorf("无效的 after 观察模式")
	}
	if !ok || len(raw) < 1 || len(raw) > 8 || strings.TrimSpace(strArg(args, "window")) == "" {
		return nil, fmt.Errorf("Batch 需要 window 和 1–8 个 actions")
	}
	steps := make([]batchStep, len(raw))
	slots := map[string]bool{}
	for i, r := range raw {
		m, ok := r.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("步骤 %d 不是对象", i+1)
		}
		step, err := parseFlowStep(m, slots)
		if err != nil {
			return nil, fmt.Errorf("步骤 %d: %w", i+1, err)
		}
		steps[i] = step
	}
	return steps, nil
}

type batchResult struct {
	ElapsedMS  int64  `json:"elapsed_ms"`
	Code       string `json:"error,omitempty"`
	Sent       *bool  `json:"action_sent,omitempty"`
	Attempts   int    `json:"recovery_attempts"`
	Suggestion string `json:"suggestion,omitempty"`
	Step       int    `json:"step"`
	State      string `json:"state"`
	Detail     string `json:"detail,omitempty"`
}

func runBatch(steps []batchStep, run func(batchStep) batchResult) callResult {
	results := make([]batchResult, 0, len(steps))
	failed := false
	for i, step := range steps {
		start := time.Now()
		r := run(step)
		r.ElapsedMS = time.Since(start).Milliseconds()
		diagnose(&r)
		r.Step = i + 1
		results = append(results, r)
		if r.State != "accepted" && r.State != "verified" && r.State != "skipped" {
			failed = true
			break
		}
	}
	data, _ := json.Marshal(results)
	if failed {
		return errResult(string(data))
	}
	return textResult(string(data))
}

func batchWindowCurrent(current, bound windowInfo, foreground uintptr) bool {
	return sameWindow(current, bound) && foreground == bound.HWND
}

func batchUsesObservations(steps []batchStep) bool {
	for _, step := range steps {
		if step.guard != "" || (step.ref != "" && !strings.HasPrefix(step.ref, "$")) {
			return true
		}
	}
	return false
}

func (s *probeServer) toolBatch(args map[string]any) callResult {
	steps, err := parseBatch(args)
	if err != nil {
		return errResult(err.Error())
	}
	stamp, err := inputStamp()
	if err != nil {
		return errResult(err.Error())
	}
	win, err := s.toolWindow(strArg(args, "window"))
	if err != nil {
		return errResult(err.Error())
	}
	for i, step := range steps {
		if step.guard != "" {
			n, err := s.refs.lookup(win, step.guard, time.Now())
			if err != nil || !(batchStep{condition: step.when}).supports(n.Role) {
				return errResult(fmt.Sprintf("步骤 %d 条件引用无效或类型不符", i+1))
			}
		}
		if step.ref == "" || strings.HasPrefix(step.ref, "$") {
			continue
		}
		n, err := s.refs.lookup(win, step.ref, time.Now())
		if err != nil || !step.supports(n.Role) {
			return errResult(fmt.Sprintf("步骤 %d 引用无效或类型不匹配，未执行", i+1))
		}
	}
	// Check the observation once at admission, not between our own steps.
	// Subsequent steps keep the existing per-input lease and live checks.
	if batchUsesObservations(steps) {
		if err := s.refs.frame.checkActivity(workerInput.Load()); err != nil {
			return errResult(err.Error())
		}
	}
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	deadline := time.Now().Add(30 * time.Second)
	after := strArg(args, "after")
	var before []string
	if after == "changes" {
		before, err = s.beforeRows(win)
		if err != nil {
			return errResult(err.Error())
		}
		s.observation = observation{}
	}
	slots := map[string]targetRef{}
	result := runBatch(steps, func(step batchStep) batchResult {
		step.input = stamp
		current, err := inspectWindow(win.HWND)
		if err != nil || !batchWindowCurrent(current, win, foregroundWindow()) || time.Now().After(deadline) {
			return stoppedWindow(win)
		}
		if lease := workerInput.Load(); lease != nil && lease.app != nil && lease.app.hosted.core != 0 && lease.app.verify(win.HWND) != nil {
			return batchResult{State: "not_sent", Code: "target_changed", Detail: errHostedChanged.Error()}
		}
		if current != win && step.ref == "" {
			return stoppedWindow(win)
		}
		win = current
		if err := step.checkInput(); err != nil {
			return batchResult{State: "not_sent", Code: "input_changed", Detail: err.Error()}
		}
		if step.wait != nil {
			opts := *step.wait
			opts.bound = &win
			opts.WindowName = win.Title
			opts.Timeout = min(opts.Timeout, time.Until(deadline).Seconds())
			if _, err := c.waitFor(opts); err != nil {
				return batchResult{State: "not_sent", Code: "wait_failed", Detail: err.Error()}
			}
		}
		if step.action == "wait" || step.action == "bind" || step.action == "scrape" {
			return s.flowRead(c, win, step, slots)
		}
		if step.guard != "" {
			ok, e := s.refs.guardMatches(c, win, step)
			if e != nil {
				return batchResult{State: "not_sent", Code: "guard_failed", Detail: e.Error()}
			}
			if !ok {
				return batchResult{State: "skipped", Detail: "guard condition false"}
			}
		}
		ref, local := slots[step.ref]
		var attempts int
		var failed batchResult
		if !local {
			ref, attempts, failed = s.prepareTarget(c, win, step, deadline)
		}
		if failed.State != "" {
			return failed
		}
		win = ref.window
		if step.guard != "" {
			ok, err := s.refs.guardMatches(c, win, step)
			if err != nil {
				return batchResult{State: "not_sent", Attempts: attempts, Code: "guard_failed", Detail: err.Error()}
			}
			if !ok {
				return batchResult{State: "skipped", Attempts: attempts, Detail: "guard condition false"}
			}
			step.when = ""
		}
		if step.action == "click" || step.action == "invoke" {
			// 按坐标落下的点击（click，以及没有 Invoke 时的降级点击）不能落在并排按钮的容器中心。
			if guard := s.guardCombo(c, win, ref.node); guard != nil {
				return batchResult{State: "not_sent", Attempts: attempts, Code: "combo_container", Detail: guard.Content[0].Text}
			}
		}
		r := executeStep(c, ref, step, deadline)
		// 物理点击产生的输入时间戳由 sendPart 记录；不能用事后全局读数吞掉用户接管。
		if lease := workerInput.Load(); lease != nil {
			stamp = lease.stamp.Load()
		}
		r.Attempts = attempts
		if step.action != "verify" && (r.State == "accepted" || r.State == "verified") {
			s.lastTarget = targetMemory{win, step.ref, ref.node.Role, step.action, time.Now()}
		}
		return r
	})
	if result.IsError || after == "" {
		return result
	}
	return s.afterAction(result, win, after, before)
}
