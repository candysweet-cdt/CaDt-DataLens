//go:build windows

package engine

// action_feedback.go：语义批次侦测用户接管，动作后只观察原窗口。
// 附加观察失败不得把已经完成的操作改判为未发送。
import (
	"encoding/json"
	"fmt"
	"strings"
	"unsafe"
)

var getInputStamp = user32.NewProc("GetLastInputInfo")

func inputStamp() (uint32, error) {
	var info struct{ size, stamp uint32 }
	info.size = uint32(unsafe.Sizeof(info))
	ok, _, _ := getInputStamp.Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return 0, fmt.Errorf("无法检查用户接管，停止动作")
	}
	return info.stamp, nil
}

func (step batchStep) checkInput() error {
	if err := checkLease(); err != nil {
		return err
	}
	if step.action == "verify" {
		return nil
	}
	stamp, err := inputStamp()
	if err != nil {
		return err
	}
	if stamp != step.input {
		return errTakenOver
	}
	return nil
}

func afterProp() map[string]any {
	return strProp("Optional after success: auto, adaptive, form, context, or changes (diff of compact controls, no edit values). Returns {steps, observation}. Observation failure never implies action failure.")
}

func (b *refBook) guardMatches(c *uiaClient, w windowInfo, step batchStep) (bool, error) {
	r, err := b.resolve(c, w, step.guard)
	if err != nil {
		return false, err
	}
	step.condition = step.when
	var matched bool
	err = r.withTarget(c, func(e obj) error {
		ok, eErr := stateMatches(e, step)
		matched = ok
		return eErr
	})
	return matched, err
}

func (s *probeServer) observeBound(w windowInfo, intent string) callResult {
	return s.observe(map[string]any{"intent": intent}, &w)
}

func (s *probeServer) afterAction(result callResult, w windowInfo, mode string, before []string) callResult {
	intent := mode
	if mode == "changes" {
		intent = "auto"
	}
	obs := s.observeBound(w, intent)
	if obs.IsError {
		obs = textResult("observation unavailable; do not repeat completed actions")
	} else if mode == "changes" {
		diff := strings.TrimPrefix(rowDelta(before, s.observation.lines, 0), "since=0 ")
		if len([]rune(diff)) <= 4000 {
			obs = textResult("changes " + diff)
			s.observation.cursor = ""
		}
	}
	feedback := struct {
		Steps       json.RawMessage `json:"steps"`
		Observation string          `json:"observation"`
	}{json.RawMessage(result.Content[0].Text), obs.Content[0].Text}
	data, err := json.Marshal(feedback)
	if err != nil {
		return result
	}
	return textResult(string(data))
}
