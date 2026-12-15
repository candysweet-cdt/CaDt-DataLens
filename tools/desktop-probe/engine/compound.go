//go:build windows

package engine

// 复合操作只在唯一前台目标内执行；启动最多一次，滚动有上限且检测停滞。
import (
	"fmt"
	"strings"
	"time"
)

func appCandidate(windows []windowInfo, name string) (windowInfo, error) {
	var hit windowInfo
	for _, w := range windows {
		if !containsFold(w.Title, name) {
			continue
		}
		if hit.HWND != 0 {
			return windowInfo{}, errAmbiguous
		}
		hit = w
	}
	return hit, nil
}
func ensureApp(name string, closeWithWorker bool) callResult {
	name = strings.TrimSpace(name)
	if name == "" {
		return errResult("ensure 需要完整应用名称")
	}
	w, err := findAppWindow(name)
	if err != nil {
		return errResult(err.Error())
	}
	launched := w.HWND == 0
	if launched {
		if !workerActive.Load() {
			return errResult("ensure 启动仅允许内置执行器")
		}
		if _, err = launchApp(name, closeWithWorker); err != nil {
			return errResult(err.Error())
		}
		w, err = findAppWindow(name)
		if err != nil || w.HWND == 0 {
			return errResult("已发出启动请求，未确认唯一窗口，请检查，勿重复启动")
		}
	}
	if lease := workerInput.Load(); lease != nil {
		stamp, e := inputStamp()
		if e != nil || stamp != lease.stamp.Load() {
			return errResult(errTakenOver.Error())
		}
	}
	if err = ensureForeground(w.HWND); err != nil {
		return errResult(err.Error())
	}
	now, e := inspectWindow(w.HWND)
	if e != nil || !sameWindow(w, now) || foregroundWindow() != w.HWND && windowPID(foregroundWindow()) != w.PID {
		return errResult("无法确认前台应用")
	}
	return textResult(fmt.Sprintf("ready=%q launched=%t", w.Title, launched))
}
func (s *probeServer) scrollUntil(args map[string]any) callResult {
	target := strings.TrimSpace(strArg(args, "target"))
	limit := 5
	if args["max_scrolls"] != nil {
		limit = intArg(args, "max_scrolls")
	}
	if target == "" || limit < 1 || limit > 10 {
		return errResult("until_visible 需要 target 和 1..10 次滚动上限")
	}
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	w, err := inspectWindow(foregroundWindow())
	if err != nil {
		return errResult(err.Error())
	}
	var last uint64
	stale := 0
	for i := 0; i <= limit; i++ {
		if checkLease() != nil || !sameWaitWindow(w) || foregroundWindow() != w.HWND {
			return errResult("已停止滚动，目标或用户输入变化")
		}
		snap, e := c.snapshot(w.HWND, walkOpts{Lean: true, Budget: time.Second}, false)
		if e != nil || snap.Stop != "" {
			return errResult("滚动检测不完整，已停止")
		}
		for _, n := range snap.Nodes {
			if !n.Rect.Empty() && containsFold(n.Name, target) {
				x, y := n.Rect.Center()
				return textResult(fmt.Sprintf("visible after %d scrolls at (%d,%d)", i, x, y))
			}
		}
		q := measurePage(w, snap.Nodes)
		if i > 0 && last == q.fingerprint {
			stale++
		} else {
			stale = 0
		}
		if stale >= 2 || i == limit {
			return errResult(fmt.Sprintf("未发现目标，界面停滞或已达上限，已滚动 %d 次", i))
		}
		last = q.fingerprint
		if res := s.toolScroll(args); res.IsError {
			return res
		}
		time.Sleep(180 * time.Millisecond)
	}
	return errResult("未发现目标")
}

// valueSettle：读回的值连续这么久不变，就认为输入已经落定。
const valueSettle = 250 * time.Millisecond

// awaitFocusedValue：输入之后读回焦点控件的值，等它落定。
func (c *uiaClient) awaitFocusedValue(want string, wait time.Duration) (string, bool) {
	return awaitValue(c.focusedValue, want, wait, time.Now, time.Sleep)
}

// awaitValue：读到期望值立即返回；一直对不上但已经稳定不变也算落定；到时限仍在变就按当时的值算。
// 一次都读不到值（密码框、没有 Value 的控件）就不再等，返回空串和 false。
// 时钟与休眠由调用方注入，输入到一半的竞态可以用假读取器复现。
func awaitValue(read func() (string, bool), want string, wait time.Duration, now func() time.Time, pause func(time.Duration)) (string, bool) {
	deadline := now().Add(wait)
	last, since := "\x00", now()
	for {
		value, ok := read()
		if !ok {
			return "", false
		}
		if strings.TrimSpace(value) == strings.TrimSpace(want) {
			return value, true
		}
		current := now()
		if value != last {
			last, since = value, current
		} else if current.Sub(since) >= valueSettle {
			return value, true
		}
		if current.After(deadline) {
			return value, true
		}
		pause(40 * time.Millisecond)
	}
}

func (c *uiaClient) verifyFocused(text string) error {
	return c.do(func() error {
		e, err := c.auto.focusedElement()
		if err != nil {
			return err
		}
		defer e.release()
		ok, err := stateMatches(e, batchStep{condition: "value_equals", text: text})
		if err != nil || !ok {
			return fmt.Errorf("输入已发送，但无法确认值或字段受保护，未提交，请勿重放")
		}
		return nil
	})
}
