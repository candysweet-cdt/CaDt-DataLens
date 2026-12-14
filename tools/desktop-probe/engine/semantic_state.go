//go:build windows

package engine

// semantic_state.go：按目标状态执行操作，写入至多一次。仅在目标仍可确认时轮询回读。
// 只报告验证是否成立，不回传输入框内容；操作存在不确定性时终止批次。
import (
	"fmt"
	"sync/atomic"
	"time"
)

func stateMatches(e obj, step batchStep) (bool, error) {
	switch step.condition {
	case "enabled":
		return e.boolProp(sElemCurrentIsEnabled)
	case "value_equals":
		protected, err := e.boolProp(sElemCurrentIsPassword)
		if err != nil || protected {
			return false, fmt.Errorf("拒绝读取或写入受保护输入框")
		}
		p, ok := e.pattern(patValue, &iidValuePattern)
		if !ok {
			return false, fmt.Errorf("输入框不支持 ValuePattern")
		}
		defer p.release()
		value, err := p.stringProp(sPatternFirst + 1)
		if err != nil {
			return false, fmt.Errorf("无法回读输入框")
		}
		return value == step.text, nil
	case "checked", "unchecked", "selected":
		role := "checkbox"
		if step.condition == "selected" {
			role = "radiobutton"
		}
		state := formState(e, role)
		if state == "unknown" {
			return false, fmt.Errorf("选择状态不可用")
		}
		if state == "mixed" && step.action != "verify" {
			return false, fmt.Errorf("三态控件处于半选，拒绝猜测切换顺序")
		}
		if step.condition == "unchecked" {
			return state == "off", nil
		}
		return state == "on", nil
	case "expanded", "collapsed":
		p, ok := e.pattern(patExpandCollapse, &iidExpandPattern)
		if !ok {
			return false, fmt.Errorf("不支持展开或折叠")
		}
		defer p.release()
		v, err := p.intProp(sPatternFirst + 2)
		if err != nil || v < 0 || v > 2 {
			return false, fmt.Errorf("展开状态不可用")
		}
		if step.condition == "expanded" {
			return v == 1, nil
		}
		return v == 0, nil
	}
	return false, fmt.Errorf("条件不可用")
}

func sendSemantic(e obj, step batchStep) error {
	switch step.action {
	case "set_value":
		return actOn(e, "value", step.text)
	case "check", "uncheck":
		return actOn(e, "toggle", "")
	case "collapse":
		p, ok := e.pattern(patExpandCollapse, &iidExpandPattern)
		if !ok {
			return fmt.Errorf("不支持折叠")
		}
		defer p.release()
		return wrapOp("Collapse", call(p, sPatternFirst+1))
	default:
		return actOn(e, step.action, "")
	}
}

func (r targetRef) readBack(c *uiaClient, step batchStep, deadline time.Time) error {
	until := minTime(deadline, time.Now().Add(1500*time.Millisecond))
	var changes <-chan struct{}
	watching := false
	for time.Now().Before(until) {
		matched := false
		err := r.withTarget(c, func(e obj) error {
			ok, err := stateMatches(e, step)
			matched = ok
			return err
		})
		if err != nil {
			return err
		}
		if matched {
			return nil
		}
		if !watching {
			watching = true
			ch, stop := watchEvents(0x8000, 0x800e, r.window.PID, nil)
			defer stop()
			changes = ch
			continue
		}
		select {
		case <-changes:
			time.Sleep(8 * time.Millisecond)
		case <-time.After(min(60*time.Millisecond, time.Until(until))):
		}
	}
	return fmt.Errorf("回读超时")
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func executeStep(c *uiaClient, r targetRef, step batchStep, deadline time.Time) batchResult {
	if !step.supports(r.node.Role) {
		// 实机：模型想点菜单项时用了 Act(action=invoke)，只得到「类型不匹配」，又试了两轮才换工具。
		verb := step.action
		if verb == "verify" {
			verb = "verify " + step.condition
		}
		return batchResult{State: "not_sent", Detail: fmt.Sprintf("%s 不支持 %s；点击用 Click(ref=…) 或 Find(query=全名, exact=true, action=click)", r.node.Role, verb)}
	}
	var sent atomic.Bool
	var skipped atomic.Bool
	sendBy := minTime(deadline, time.Now().Add(5*time.Second))
	err := r.withTarget(c, func(e obj) error {
		if err := step.checkInput(); err != nil {
			return err
		}
		if step.when != "" {
			guard := step
			guard.condition = step.when
			ok, err := stateMatches(e, guard)
			if err != nil {
				return err
			}
			if !ok {
				skipped.Store(true)
				return nil
			}
		}
		if step.condition != "" {
			ok, err := stateMatches(e, step)
			if err != nil || ok {
				return err
			}
			if step.action == "verify" {
				return fmt.Errorf("验证条件未满足")
			}
		}
		if err := r.checkWindow(); err != nil {
			return err
		}
		if time.Now().After(sendBy) {
			return fmt.Errorf("动作已超时")
		}
		if err := step.checkInput(); err != nil {
			return err
		}
		if step.action == "click" {
			return clickVerified(c, e, r, sendBy, &sent)
		}
		if step.action == "invoke" {
			return invokeButton(c, e, r, sendBy, &sent)
		}
		sent.Store(true)
		markSent()
		return sendSemantic(e, step)
	})
	if err != nil {
		if sent.Load() {
			if step.condition != "" && time.Now().Before(sendBy) && step.checkInput() == nil && r.readBack(c, step, deadline) == nil {
				if step.verify == nil {
					return batchResult{State: "verified", Detail: "发送异常，已通过只读回查确认状态"}
				}
				return batchResult{State: "sent_unverified", Detail: "目标状态已确认，附加条件未知，勿重放"}
			}
			return batchResult{State: "unconfirmed", Detail: "发送结果不确定，请重新观察，勿重放"}
		}
		if err == errTakenOver {
			return batchResult{State: "not_sent", Code: "input_changed", Detail: err.Error()}
		}
		if foregroundWindow() != r.window.HWND {
			return stoppedWindow(r.window)
		}
		return batchResult{State: "not_sent", Detail: err.Error()}
	}
	if skipped.Load() {
		return batchResult{State: "skipped", Detail: "when condition false"}
	}
	if sent.Load() && step.condition != "" {
		if err := r.readBack(c, step, deadline); err != nil {
			return batchResult{State: "sent_unverified", Detail: "未能确认目标状态，勿重放：" + err.Error()}
		}
	}
	if step.verify != nil {
		post := *step.verify
		post.Timeout = min(post.Timeout, time.Until(deadline).Seconds())
		if post.Timeout <= 0 {
			if !sent.Load() {
				return batchResult{State: "not_sent", Detail: "附加验证超时"}
			}
			return batchResult{State: "sent_unverified", Detail: "附加验证超时，勿重放"}
		}
		if result := verifyAction(c, r.window, &post, ""); result.IsError {
			if !sent.Load() {
				return batchResult{State: "not_sent", Detail: "原状态已满足，但附加验证失败"}
			}
			return batchResult{State: "sent_unverified", Detail: result.Content[0].Text}
		}
	}
	if !sent.Load() {
		return batchResult{State: "verified", Detail: "condition met without input"}
	}
	if step.condition != "" || step.verify != nil {
		return batchResult{State: "verified"}
	}
	return batchResult{State: "accepted"}
}
