//go:build windows

package engine

// waitfor.go：Wait / WaitFor —— 轮询前台窗口标题或 UIA 元素状态，不反复重建整棵树。

import (
	"fmt"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func waitSeconds(seconds int) error {
	if seconds < 0 {
		return fmt.Errorf("duration 不能为负")
	}
	if seconds > 600 {
		return fmt.Errorf("duration 过大（最多 600 秒）")
	}
	time.Sleep(time.Duration(seconds) * time.Second)
	return nil
}

type waitForOpts struct {
	Source     string
	Any        []waitForOpts
	sample     waitSample
	Condition  string
	Text       string
	WindowName string
	Timeout    float64
	Interval   float64
	UseDOM     bool
	bound      *windowInfo // 验证动作时固定到原 HWND 和进程，不能匹配同名窗口
}

func normalizeWaitCondition(condition string) (string, error) {
	normalized := strings.ToLower(strings.TrimSpace(condition))
	normalized = strings.ReplaceAll(normalized, "-", "_")
	aliases := map[string]string{
		"text": "text_exists", "window": "active_window", "element": "element_exists",
		"enabled": "element_enabled", "focused": "focused_element",
		"element_appeared": "element_exists",
		"title":            "title_contains", "window_title": "title_contains",
	}
	if alias, ok := aliases[normalized]; ok {
		normalized = alias
	}
	switch normalized {
	case "text_exists", "active_window", "element_exists", "element_enabled", "focused_element", "window_ready", "ui_stable", "document_ready", "element_disappeared", "content_changed", "dialog_opened", "title_contains", "any_of":
		return normalized, nil
	}
	return "", fmt.Errorf("condition 必须是 %s", conditions)
}

func validateWaitFor(o waitForOpts) (string, error) {
	condition, err := normalizeWaitCondition(o.Condition)
	if err != nil {
		return "", err
	}
	if o.Timeout <= 0 || o.Timeout > 120 {
		return "", fmt.Errorf("timeout 必须在 (0, 120] 秒内；单次等待上限 30 秒")
	}
	if o.Interval <= 0 || o.Interval > 5 {
		return "", fmt.Errorf("interval 必须在 (0, 5] 秒内")
	}
	if condition == "any_of" && len(o.Any) == 0 {
		return "", fmt.Errorf("any_of 不能为空")
	}
	if o.Source != "" && o.Source != "uia" && o.Source != "auto" && o.Source != "document" {
		return "", fmt.Errorf("source 必须为 uia/auto/document")
	}
	if (condition == "text_exists" || condition == "element_disappeared" || condition == "title_contains") && strings.TrimSpace(o.Text) == "" {
		return "", fmt.Errorf("condition=%s 时 text 不能为空", condition)
	}
	if condition == "active_window" && o.WindowName == "" && o.Text == "" {
		return "", fmt.Errorf("condition=active_window 时 text 或 window_name 至少给一个")
	}
	if (condition == "element_exists" || condition == "element_enabled") && o.WindowName == "" && o.Text == "" {
		return "", fmt.Errorf("condition=%s 时 text 或 window_name 至少给一个", condition)
	}
	return condition, nil
}

func (c *uiaClient) waitFor(o waitForOpts) (string, error) {
	condition, err := validateWaitFor(o)
	if err != nil {
		return "", err
	}
	started := time.Now()
	deadline := started.Add(time.Duration(o.Timeout * float64(time.Second)))
	attempts := 0
	last := "条件没有被评估"
	note := ""
	o.Condition = condition
	if o.UseDOM && o.Source == "" {
		o.Source = "document"
	}
	var changes <-chan struct{}
	var stop func()
	wakes := 0
	for {
		checked := time.Now()
		attempts++
		if o.bound != nil && (!sameWaitWindow(*o.bound) || foregroundWindow() != o.bound.HWND) {
			return "", fmt.Errorf("原目标窗口已变化")
		}
		ok, detail := c.checkSmart(&o, deadline)
		if o.bound != nil && (!sameWaitWindow(*o.bound) || foregroundWindow() != o.bound.HWND || time.Now().After(deadline)) {
			return "", fmt.Errorf("目标窗口已变化或验证超时")
		}
		if ok {
			if wakes > 0 {
				note += fmt.Sprintf("（事件唤醒 %d 次）", wakes)
			}
			return fmt.Sprintf("已满足 %s：%s；用时 %.2fs，轮询 %d 次%s",
				condition, detail, time.Since(started).Seconds(), attempts, note), nil
		}
		last = detail
		remaining := time.Until(deadline)
		if remaining <= 0 {
			break
		}
		if attempts == 1 {
			if o.WindowName == "" && condition != "active_window" && condition != "dialog_opened" {
				if w, e := inspectWindow(foregroundWindow()); e == nil {
					changes, stop = watchEvents(0x8000, 0x800e, w.PID, nil)
				} else {
					stop = func() {}
				}
			} else if condition == "dialog_opened" {
				changes, stop = watchWait("active_window", "")
			} else {
				changes, stop = watchWait(condition, o.WindowName)
			}
			defer stop()
			if changes != nil {
				continue
			} // 注册后复查，防止初检与订阅间状态改变
		}
		delay := waitDelay(time.Duration(o.Interval*float64(time.Second)), time.Since(checked), remaining)
		select {
		case <-changes:
			wakes++
			// 合并事件风暴，避免高频 UIA 建树。
			time.Sleep(min(remaining, 20*time.Millisecond))
		case <-time.After(delay):
		}
		if !time.Now().Before(deadline) {
			break
		}
	}
	return "", fmt.Errorf("等待 %s 超时（%.1fs，轮询 %d 次）：%s%s；当前窗口 %q%s",
		condition, o.Timeout, attempts, last, note, truncate(foregroundTitle(), 80), timeoutHint(condition))
}

// timeoutHint：有些条件等不到，不是因为界面没动，而是变化在等待开始之前就已经发生。
func timeoutHint(condition string) string {
	switch condition {
	case "content_changed", "document_ready", "element_disappeared", "any_of":
		return "。若变化在等待开始前已经发生，直接 Observe 确认现状，不要再等"
	case "title_contains", "active_window":
		return "。页面可能已跳转到别的标题，用 Observe 或 Scrape 核对"
	case "ui_stable":
		return "。Chromium/CEF/WebView 窗口的界面树常被判 partial，ui_stable 会降级为约 600ms 无变化判定；网页类优先用 document_ready 或 text_exists"
	}
	return ""
}

func sameWaitWindow(w windowInfo) bool {
	current, err := inspectWindow(w.HWND)
	return err == nil && current.PID == w.PID && current.HWND == w.HWND
}
func (c *uiaClient) checkWait(condition string, o waitForOpts) (bool, string) {
	if condition == "title_contains" {
		// 标题变化由可访问性名称变化事件唤醒，不需要建树。
		hwnd := foregroundWindow()
		if o.bound != nil {
			hwnd = o.bound.HWND
		}
		title := windowTitle(hwnd)
		if containsFold(title, o.Text) {
			return true, fmt.Sprintf("窗口标题 %q 含 %q", title, o.Text)
		}
		return false, fmt.Sprintf("窗口标题是 %q", title)
	}
	if o.bound != nil {
		matches, _, err := c.find(o.bound.HWND, walkOpts{Budget: time.Second}, findOpts{Name: o.Text, Max: 1, EnabledOnly: condition == "element_enabled", Interactive: condition == "element_enabled"})
		if err != nil {
			return false, err.Error()
		}
		return len(matches) > 0, "检查原窗口的控件名称与状态"
	}
	switch condition {
	case "active_window":
		expected := o.WindowName
		if expected == "" {
			expected = o.Text
		}
		title := foregroundTitle()
		if title == "" {
			if hwnd := foregroundWindow(); hwnd != 0 {
				if name, err := c.elementName(hwnd); err == nil {
					title = name
				}
			}
		}
		if containsFold(title, expected) {
			return true, fmt.Sprintf("前台窗口 %q", title)
		}
		return false, fmt.Sprintf("前台窗口是 %q", title)

	case "text_exists":
		for _, w := range listWindows() {
			if (o.WindowName == "" || containsFold(w.Title, o.WindowName)) && containsFold(w.Title, o.Text) {
				return true, fmt.Sprintf("窗口标题 %q 含 %q", w.Title, o.Text)
			}
		}
		hwnd, err := targetWindow(o.WindowName)
		if err != nil {
			return false, err.Error()
		}
		matches, _, err := c.find(hwnd, walkOpts{MaxNodes: 2000, Budget: time.Second}, findOpts{Name: o.Text, Max: 1})
		if err != nil {
			return false, "查找失败：" + err.Error()
		}
		if len(matches) > 0 {
			return true, fmt.Sprintf("元素 %q 出现", matches[0].Name)
		}
		return false, fmt.Sprintf("元素名中没有 %q", o.Text)

	case "element_exists", "element_enabled":
		if strings.TrimSpace(o.Text) == "" {
			if _, err := resolveWindow(o.WindowName); err != nil {
				return false, err.Error()
			}
			return true, "目标窗口已出现"
		}
		hwnd, err := targetWindow(o.WindowName)
		if err != nil {
			return false, err.Error()
		}
		matches, _, err := c.find(hwnd, walkOpts{MaxNodes: 2000, Budget: time.Second}, findOpts{Name: o.Text, Max: 1, EnabledOnly: condition == "element_enabled"})
		if err != nil {
			return false, "查找失败：" + err.Error()
		}
		if len(matches) > 0 {
			return true, fmt.Sprintf("元素 %q 出现（enabled=%v）", matches[0].Name, matches[0].Enabled)
		}
		return false, fmt.Sprintf("元素名中没有 %q", o.Text)

	case "focused_element":
		node, err := c.focusedNode()
		if err != nil {
			return false, "读取焦点元素失败：" + err.Error()
		}
		if o.Text != "" && !containsFold(node.Name, o.Text) {
			return false, fmt.Sprintf("焦点元素是 %q", node.Name)
		}
		if o.WindowName != "" && !containsFold(foregroundTitle(), o.WindowName) {
			return false, fmt.Sprintf("前台窗口是 %q，不是 %q", foregroundTitle(), o.WindowName)
		}
		return true, fmt.Sprintf("焦点元素 %q", node.Name)
	}
	return false, "不支持的条件 " + condition
}

func containsFold(haystack, needle string) bool {
	return strings.Contains(strings.ToLower(haystack), strings.ToLower(needle))
}

func targetWindow(pattern string) (uintptr, error) {
	if strings.TrimSpace(pattern) == "" {
		hwnd := foregroundWindow()
		if hwnd == 0 {
			return 0, fmt.Errorf("没有前台窗口")
		}
		return hwnd, nil
	}
	win, err := resolveWindow(pattern)
	if err != nil {
		return 0, err
	}
	return win.HWND, nil
}

func foregroundTitle() string {
	hwnd := foregroundWindow()
	if hwnd == 0 {
		return ""
	}
	n, _, _ := procGetWindowTextLengthW.Call(hwnd)
	if n == 0 {
		return ""
	}
	buf := make([]uint16, int(n)+1)
	procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return windows.UTF16ToString(buf)
}

func (c *uiaClient) elementName(hwnd uintptr) (string, error) {
	var name string
	err := c.do(func() error {
		e, err := c.auto.elementFromWindow(hwnd)
		if err != nil {
			return err
		}
		defer e.release()
		name = strings.TrimSpace(c.str(e, rdName))
		return nil
	})
	return name, err
}

func (c *uiaClient) focusedNode() (Node, error) {
	var node Node
	err := c.do(func() error {
		e, err := c.auto.focusedElement()
		if err != nil {
			return err
		}
		defer e.release()
		node = c.rowOf(e, 0, false)
		return nil
	})
	return node, err
}
