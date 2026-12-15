//go:build windows

package engine

// 智能等待沿用事件唤醒和限时轮询。每个条件独立维护稳定性采样，共用一次截止时间。
import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

const conditions = "active_window | window_ready | ui_stable | document_ready | text_exists | element_exists | element_appeared | element_disappeared | element_enabled | focused_element | content_changed | dialog_opened | title_contains | any_of"

// internalPageTitles 是浏览器自己的新建标签页、空白页一类的标题。这类页面同样“有正文”，
// 不能当作导航完成：实测中 document_ready 在新标签页上就已经满足。
var internalPageTitles = []string{"新标签页", "新建标签页", "new tab", "about:blank", "起始页", "start page"}

func internalPageTitle(title string) bool {
	lower := strings.ToLower(strings.TrimSpace(title))
	if lower == "" {
		return true
	}
	for _, mark := range internalPageTitles {
		if strings.Contains(lower, mark) {
			return true
		}
	}
	// 标题只剩浏览器自己的名字：没有打开任何页面。
	for _, name := range []string{"google chrome", "microsoft edge", "mozilla firefox", "brave", "opera", "vivaldi"} {
		if lower == name {
			return true
		}
	}
	return false
}

type waitSample struct {
	base, last pageQuality
	since      time.Time
}

// unstableStableWindow：界面树被判 partial（Chromium/CEF/WebView 类窗口常见：容器多、控件少）
// 但指纹连续不变这么久，ui_stable 也按「无变化」满足——否则这类窗口永远等不到 stable。
const unstableStableWindow = 600 * time.Millisecond

func (p *waitSample) match(q pageQuality, change bool) bool {
	ok, _ := p.matchState(q, change)
	return ok
}

// matchState 的第二个返回值表示是否走了「界面树 partial、按无变化降级」的判定。
func (p *waitSample) matchState(q pageQuality, change bool) (bool, bool) {
	if p.base.window.HWND == 0 {
		p.base = q
	}
	if change {
		return p.base.window.HWND == q.window.HWND && p.base.window.PID == q.window.PID && (p.base.window.Title != q.window.Title || p.base.fingerprint != q.fingerprint), false
	}
	same := sameWindow(q.window, p.last.window) && q.fingerprint == p.last.fingerprint
	if !same {
		p.last = q
		p.since = q.at
		return false, false
	}
	switch q.state(pageQuality{}) {
	case "stable":
		return q.at.Sub(p.since) >= 100*time.Millisecond, false
	case "loading":
		// 还在加载（loading 文案 / 空树）：继续等，不累计无变化时间。
		p.since = q.at
		return false, false
	}
	return q.at.Sub(p.since) >= unstableStableWindow, true
}
func parseSmartWait(args map[string]any) (waitForOpts, error) {
	o := waitForOpts{Condition: strArg(args, "condition"), Text: strings.TrimSpace(strArg(args, "text")), WindowName: strings.TrimSpace(strArg(args, "window_name")), Timeout: floatArg(args, "timeout"), Interval: floatArg(args, "interval"), Source: strArg(args, "source"), UseDOM: boolArg(args, "use_dom")}
	if o.Timeout == 0 {
		o.Timeout = 10
	}
	if o.Interval == 0 {
		o.Interval = .2
	}
	if o.UseDOM && o.Source == "" {
		o.Source = "document"
	}
	if o.Condition == "any_of" {
		list, ok := args["any_of"].([]any)
		if !ok || len(list) == 0 || len(list) > 5 {
			return o, fmt.Errorf("any_of 需要 1–5 个条件")
		}
		for _, v := range list {
			sub, ok := v.(map[string]any)
			if !ok || strings.EqualFold(strings.ReplaceAll(strings.TrimSpace(strArg(sub, "condition")), "-", "_"), "any_of") {
				return o, fmt.Errorf("any_of 不支持嵌套")
			}
			child := make(map[string]any, len(sub)+1)
			for k, value := range sub {
				switch k {
				case "condition", "source", "window_name", "text":
					child[k] = value
				default:
					return o, fmt.Errorf("未知子条件字段 %s", k)
				}
			}
			if o.WindowName != "" {
				if title := strArg(child, "window_name"); title != "" && title != o.WindowName {
					return o, fmt.Errorf("子条件不能更换目标窗口")
				}
				child["window_name"] = o.WindowName
			}
			if child["source"] == nil {
				child["source"] = o.Source
			}
			part, err := parseSmartWait(child)
			if err != nil {
				return o, err
			}
			o.Any = append(o.Any, part)
		}
	}
	cond, err := validateWaitFor(o)
	o.Condition = cond
	return o, err
}
func (c *uiaClient) documentMatch(w windowInfo, text string) bool {
	if w.HWND != foregroundWindow() {
		return false
	}
	process := adapterProcess(w.PID)
	found := false
	_, err := c.walkTree(w.HWND, walkOpts{MaxDepth: 24, Budget: time.Second, Done: func() bool { return found }}, func(e obj, n Node) (bool, error) {
		if n.Role != "document" || n.Offscreen || n.Rect.Empty() || !webDocument(process, c.str(e, rdFramework), c.str(e, rdClass)) {
			return false, nil
		}
		if protected, err := e.boolProp(sElemCurrentIsPassword); err != nil || protected {
			return false, nil
		}
		body, err := documentText(e, 32000)
		found = err == nil && body != "" && containsFold(body, text)
		return false, nil
	})
	now, e := inspectWindow(w.HWND)
	return err == nil && e == nil && now == w && foregroundWindow() == w.HWND && found
}
func (c *uiaClient) checkSmart(o *waitForOpts, until time.Time) (bool, string) {
	if o.Condition == "any_of" {
		for i := range o.Any {
			if time.Now().After(until) {
				break
			}
			part := &o.Any[i]
			part.bound = o.bound
			if ok, detail := c.checkSmart(part, until); ok {
				// 带上下标：模型据此知道是哪个条件成立、该相信什么。
				return true, fmt.Sprintf("#%d %s %s", i+1, part.Condition, detail)
			}
		}
		return false, "所有候选条件均未满足"
	}
	if o.Condition == "text_exists" && o.Source != "document" {
		if ok, d := c.checkWait(o.Condition, *o); ok || o.Source == "uia" {
			return ok, d
		}
	} else if o.Condition != "text_exists" {
		switch o.Condition {
		case "ui_stable", "content_changed", "document_ready", "element_disappeared", "window_ready", "dialog_opened":
		default:
			return c.checkWait(o.Condition, *o)
		}
	}
	w, err := inspectWindow(foregroundWindow())
	if err != nil || o.bound != nil && (w.HWND != o.bound.HWND || w.PID != o.bound.PID) || o.bound == nil && o.WindowName != "" && !containsFold(w.Title, o.WindowName) {
		return false, "前台目标未就绪"
	}
	switch o.Condition {
	case "dialog_opened":
		owner, _, _ := procGetAncestor.Call(w.HWND, 3)
		return nativeClass(w.HWND) == "#32770" || owner != 0 && owner != w.HWND, "前台对话框"
	case "document_ready":
		// 没给目标文字时，至少要不是浏览器自己的内部页面。
		if internalPageTitle(w.Title) {
			return false, "仍是浏览器内部页面 " + strconv.Quote(truncate(w.Title, 40))
		}
		return c.documentMatch(w, o.Text), "前台网页正文"
	case "text_exists":
		return c.documentMatch(w, o.Text), "前台网页正文"
	case "window_ready":
		iconic, _, _ := procIsIconic.Call(w.HWND)
		return iconic == 0 && w.Rect.width() > 0 && w.Rect.height() > 0 && containsFold(w.Title, o.Text), "前台窗口就绪"
	}
	snap, err := c.snapshot(w.HWND, walkOpts{Lean: true, Budget: min(time.Until(until), time.Second)}, false)
	if err != nil || snap.Stop != "" || len(snap.Nodes) == 0 || foregroundWindow() != w.HWND {
		return false, "界面树不完整"
	}
	q := measurePage(w, snap.Nodes)
	if o.Condition == "element_disappeared" {
		if q.state(pageQuality{}) != "stable" {
			return false, "界面不稳定"
		}
		for _, n := range snap.Nodes {
			if containsFold(n.Name, o.Text) {
				return false, "元素仍存在"
			}
		}
		return true, "元素已消失"
	}
	ok, fallback := o.sample.matchState(q, o.Condition == "content_changed")
	if ok && fallback {
		return true, fmt.Sprintf("界面无变化约 %dms（界面树 state=%s，按无变化降级判定）", unstableStableWindow/time.Millisecond, q.state(pageQuality{}))
	}
	return ok, "界面采样"
}
