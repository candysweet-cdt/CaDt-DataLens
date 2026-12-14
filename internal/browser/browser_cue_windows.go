//go:build windows

package browser

import (
	"context"
	"fmt"
	"time"
)

var foregroundBrowserOwner = func(owner uintptr) bool {
	hwnd, _, _ := browserUser32.NewProc("GetForegroundWindow").Call()
	return owner != 0 && hwnd == owner
}

// User choice is scoped to this physical tab and lost when closed. A model
// has no settings action or selector for arbitrary app windows.
func (h *Host) BrowserConfigureActions(ctx context.Context, id string, batch, cursor bool) error {
	inst := h.actionOwner(ctx, id)
	if inst == nil {
		return fmt.Errorf("此标签不在当前窗口")
	}
	var unavailable bool
	err := browserHostRunWith(2*time.Second, func() {
		if browserGet(id) != inst || inst.ops.nav == nil || ctx.Err() != nil {
			unavailable = true
			return
		}
		inst.ops.epoch++ // Switching targets/settings revokes all outstanding tickets and refs.
		inst.ops.disableBatch = !batch
		inst.ops.cursor = cursor
		if !cursor {
			clearBrowserCue(inst, false)
		}
	})
	if err != nil {
		return err
	}
	if unavailable {
		return fmt.Errorf("当前页面不支持浏览器动作设置")
	}
	return nil
}

// A DOM removal acknowledgement is not a composed frame. Request two frames
// before capture and skip the frame on timeout, rather than leaking the cue.
const clearCueScript = `(()=>{
    const key=Symbol.for('datalens.browser.cue.v1');
    window[key]?.remove();
    const paint=Symbol.for('datalens.browser.cue.paint.v1');
    window[paint]=false;
    requestAnimationFrame(()=>requestAnimationFrame(()=>{window[paint]=true;}));
    return !window[key];
})()`
const cuePaintedScript = `window[Symbol.for('datalens.browser.cue.paint.v1')]===true && !window[Symbol.for('datalens.browser.cue.v1')]`

func clearBrowserCue(inst *browserInstance, wait bool) bool {
	if inst == nil || inst.webview == nil || !inst.ops.cuePending {
		return true
	}
	until := time.Now().Add(150 * time.Millisecond)
	eval := func(script string) bool {
		if inst.webview == nil {
			return false
		}
		h, err := wvCallExecScriptStart(inst.webview, script)
		if err != nil {
			return false
		}
		if !wait {
			return true
		}
		got, err := h.waitPump(time.Until(until))
		return err == nil && got == "true"
	}
	if !eval(clearCueScript) {
		return false
	}
	if !wait {
		return true
	}
	for time.Now().Before(until) {
		if eval(cuePaintedScript) {
			inst.ops.cuePending = false
			return true
		}
		time.Sleep(4 * time.Millisecond)
	}
	return false
}
