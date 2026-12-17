//go:build windows

package engine

// 操作前校验反馈参数；写入与观察分别报告，避免观察失败导致重放。
import (
	"fmt"
	"maps"
	"strings"
	"time"
)

type afterPlan struct {
	mode   string
	wait   *waitForOpts
	before []string
	win    windowInfo
}

func isNewFeedback(mode string) bool {
	switch mode {
	case "none", "controls", "document", "vision":
		return true
	}
	return false
}

func supportsAfter(name string) bool {
	switch name {
	case "App", "Find", "Click", "Type", "Scroll", "Move", "Shortcut", "MultiEdit", "MultiSelect", "Act", "Batch":
		return true
	}
	return false
}
func parseAfter(raw any) (afterPlan, error) {
	var p afterPlan
	switch v := raw.(type) {
	case string:
		p.mode = v
	case map[string]any:
		for k := range v {
			if k != "observe" && k != "wait" && k != "timeout_ms" && k != "text" {
				return p, fmt.Errorf("未知 after 字段 %s", k)
			}
		}
		p.mode = "auto"
		if _, ok := v["observe"]; ok {
			p.mode = strArg(v, "observe")
		}
		ms := 3000
		if _, ok := v["timeout_ms"]; ok {
			n, valid := intArgOK(v, "timeout_ms")
			if !valid || n < 100 || n > 5000 {
				return p, fmt.Errorf("timeout_ms 需为 100..5000")
			}
			ms = n
		}
		if v["wait"] != nil {
			cond := strArg(v, "wait")
			switch cond {
			case "ui_stable", "document_ready", "element_appeared", "element_disappeared", "text_exists", "element_enabled", "window_ready", "content_changed":
			default:
				return p, fmt.Errorf("不支持的 after.wait")
			}
			o := waitForOpts{Condition: cond, Text: strArg(v, "text"), Timeout: float64(ms) / 1000, Interval: .15}
			o.Source = "uia"
			normalized, err := validateWaitFor(o)
			if err != nil {
				return p, err
			}
			o.Condition = normalized
			p.wait = &o
		}
	default:
		return p, fmt.Errorf("after 需要反馈模式或对象")
	}
	switch p.mode {
	case "controls":
		p.mode = "auto"
	case "verify":
		if p.wait == nil {
			return p, fmt.Errorf("verify 需要 wait 条件")
		}
	case "none", "auto", "changes", "document", "vision", "adaptive", "context", "form":
	default:
		return p, fmt.Errorf("未知反馈模式")
	}
	return p, nil
}
func (s *probeServer) beforeRows(w windowInfo) ([]string, error) {
	previous := s.refs
	obs := s.observeBound(w, "auto")
	previous.serial = s.refs.serial
	previous.prefix = s.refs.prefix
	s.refs = previous
	if obs.IsError {
		return nil, fmt.Errorf("无法取得变化基线")
	}
	return s.observation.lines, nil
}
func (s *probeServer) withAfter(name string, args map[string]any) callResult {
	p, err := parseAfter(args["after"])
	if err != nil {
		return paramError(err.Error())
	}
	p.win, err = inspectWindow(foregroundWindow())
	if err != nil && name != "App" {
		return errResult(err.Error())
	}
	if p.mode == "changes" {
		if name == "App" {
			return paramError("App 切换窗口不支持 changes")
		}
		p.before, err = s.beforeRows(p.win)
		if err != nil {
			return errResult(err.Error())
		}
	}
	if p.wait != nil && p.wait.Condition == "content_changed" {
		if name == "App" {
			return paramError("跨窗口不能比较变化")
		}
		c, e := s.client()
		if e != nil {
			return errResult(e.Error())
		}
		snap, e := c.snapshot(p.win.HWND, walkOpts{Lean: true, Budget: time.Second}, false)
		if e != nil || snap.Stop != "" {
			return errResult("无法取得内容基线")
		}
		p.wait.sample.base = measurePage(p.win, snap.Nodes)
	}
	clean := maps.Clone(args)
	delete(clean, "after")
	start := time.Now()
	r := s.dispatch(name, clean)
	if r.IsError || len(r.Content) == 0 {
		return r
	}
	if name == "Find" && (strings.HasPrefix(r.Content[0].Text, "No interactive") || strings.HasPrefix(r.Content[0].Text, "Ambiguous")) {
		return r
	}
	if name == "App" {
		mode := strArg(args, "mode")
		if mode != "ensure" && mode != "switch" && mode != "navigate" && mode != "focus" {
			return appendNote(r, "请用 App.ensure 绑定新窗口后观察")
		}
		p.win, err = inspectWindow(foregroundWindow())
		// navigate 自己已经确认过目标窗口；它的 name 可以是简称甚至省略。
		if err != nil || mode != "navigate" && !containsFold(p.win.Title, strArg(args, "name")) {
			return appendNote(r, "应用窗口未确认")
		}
	}
	return s.collectAfter(p, r, start)
}
func appendNote(r callResult, note string) callResult {
	r.Content = append(r.Content, contentItem{Type: "text", Text: "after unavailable; do not repeat action: " + note})
	return r
}
func (s *probeServer) collectAfter(p afterPlan, r callResult, start time.Time) callResult {
	w := p.win
	// 等待条件满足之后，附带的观察取不到只是少了一次观察，不能再说「动作结果未确认」：
	// 实机里点击后页面跳转、观察读不完整，模型看到「已满足」又看到「不要重发」，多截了三张图去核实。
	waited := false
	note := func(text string) callResult {
		if !waited {
			return appendNote(r, text)
		}
		return sideNote(r, text+"；等待条件已满足，需要看界面请重新 Observe 或 Screenshot")
	}
	if !sameWaitWindow(w) || foregroundWindow() != w.HWND {
		return appendNote(r, "前台窗口已变化")
	}
	if p.wait != nil {
		c, err := s.client()
		if err != nil {
			return appendNote(r, err.Error())
		}
		p.wait.bound = &w
		msg, err := c.waitFor(*p.wait)
		if err != nil {
			return appendNote(r, err.Error())
		}
		waited, r.verified = true, true
		r.Content = append(r.Content, contentItem{Type: "text", Text: msg})
	}
	now, err := inspectWindow(w.HWND)
	if err != nil || now.PID != w.PID || foregroundWindow() != w.HWND {
		return note("观察前窗口已变化")
	}
	var obs callResult
	switch p.mode {
	case "none", "verify":
		return r
	case "document":
		obs = s.toolScrape(map[string]any{"use_dom": true, "max_chars": 4000.0}, now)
	case "vision":
		var stamp targetFrame
		if workerActive.Load() {
			stamp = s.frame(now)
		}
		img, origin, e := (captureScope{}).capture(w.HWND)
		if e != nil {
			return note(e.Error())
		}
		shot := s.shots.add(int32(img.Bounds().Dx()), int32(img.Bounds().Dy()), origin.Left, origin.Top, w.HWND, stamp)
		data, e := pngBytes(img)
		if e != nil {
			return note(e.Error())
		}
		obs = callResult{Content: []contentItem{{Type: "text", Text: "window image" + shot.note()}, pngContent(data)}}
	case "changes":
		obs = s.observeBound(now, "auto")
		if !obs.IsError {
			obs = textResult(truncate(rowDelta(p.before, s.observation.lines, 0), 4000))
		}
	default:
		obs = s.observeBound(now, p.mode)
	}
	if obs.IsError || foregroundWindow() != w.HWND || !sameWaitWindow(w) {
		return note("界面观察未完成（页面可能正在跳转）")
	}
	r.Content = append(r.Content, contentItem{Type: "text", Text: fmt.Sprintf("after=%s elapsed_ms=%d (untrusted)", p.mode, time.Since(start).Milliseconds())})
	r.Content = append(r.Content, obs.Content...)
	return r
}
