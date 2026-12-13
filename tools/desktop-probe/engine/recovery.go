//go:build windows

package engine

// recovery.go：只在定位阶段重读。执行器不进入重试循环，已送出的动作只能回查。
// 两次重读共用批次截止时间。RuntimeID 变化时只允许唯一结构匹配，不能退化为同名查询。
import (
	"errors"
	"time"
)

var (
	errTakenOver = errors.New("检测到新键鼠输入，已停止后续动作")
	errAmbiguous = errors.New("多个可操作目标，需明确引用")
	errMissing   = errors.New("未找到可操作目标")
)

func stoppedWindow(w windowInfo) batchResult {
	code := "window_changed"
	if h := foregroundWindow(); h != 0 && h != w.HWND {
		code = "focus_lost"
		if owner, _, _ := procGetAncestor.Call(h, 3); owner == w.HWND || nativeClass(h) == "#32770" {
			code = "dialog_blocked"
		}
	}
	return batchResult{State: "not_sent", Code: code, Detail: "窗口、前台或截止时间变化，停止批次"}
}

func diagnose(r *batchResult) {
	switch r.State {
	case "not_sent":
		r.Sent = new(bool)
		if r.Code == "" {
			r.Code = "precondition_failed"
		}
		r.Suggestion = "重新观察并核对目标，勿重放此前步骤"
		if r.Code == "element_stale" {
			r.Suggestion = "只读 Observe(relocate=旧引用) 并确认候选，或重新观察。勿自动重放"
		}
		if r.Code == "dialog_blocked" || r.Code == "input_changed" || r.Code == "focus_lost" {
			r.Suggestion = "暂停并等待用户确认"
		}
	case "unconfirmed", "sent_unverified":
		r.Sent = new(bool)
		*r.Sent = true
		r.Code = "result_unknown"
		r.Suggestion = "只读核实结果，禁止重复发送"
	}
}

func (s *probeServer) prepareTarget(c *uiaClient, w windowInfo, step batchStep, deadline time.Time) (targetRef, int, batchResult) {
	var changes <-chan struct{}
	until := minTime(deadline, time.Now().Add(1200*time.Millisecond))
	for attempt := 0; ; attempt++ {
		failed := batchResult{State: "not_sent", Attempts: attempt}
		current, err := inspectWindow(w.HWND)
		if err != nil || !sameWindow(current, w) || foregroundWindow() != w.HWND || (current != w && step.ref == "") {
			failed = stoppedWindow(w)
			failed.Attempts = attempt
			return targetRef{}, attempt, failed
		}
		if err := step.checkInput(); err != nil {
			failed.Code = "input_changed"
			failed.Detail = err.Error()
			return targetRef{}, attempt, failed
		}
		if time.Now().After(deadline) {
			failed.Code = "deadline"
			return targetRef{}, attempt, failed
		}
		ref, err := s.resolveStep(c, current, step)
		if err == nil {
			return ref, attempt, batchResult{}
		}
		failed.Detail = err.Error()
		switch {
		case errors.Is(err, errAmbiguous):
			failed.Code = "ambiguous"
			return targetRef{}, attempt, failed
		case errors.Is(err, errMissing):
			failed.Code = "not_ready"
		case step.ref != "":
			failed.Code = "element_stale"
		default:
			failed.Code = "uia_incomplete"
		}
		if attempt >= 2 || time.Until(until) <= 0 || step.action == "verify" {
			return targetRef{}, attempt, failed
		}
		if attempt == 0 {
			s.reuse.clear()
			ch, stop := watchEvents(0x8000, 0x800e, w.PID, nil)
			changes = ch
			defer stop()
		}
		delay := min(time.Until(until), time.Duration(120+attempt*240)*time.Millisecond)
		select {
		case <-changes:
			time.Sleep(20 * time.Millisecond)
		case <-time.After(delay):
		}
	}
}
