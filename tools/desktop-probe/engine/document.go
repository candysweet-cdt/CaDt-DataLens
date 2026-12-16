//go:build windows

package engine

// document.go：仅从前台浏览器或嵌入式网页的 UIA Document 读取无障碍正文。
// 无导航、网络请求、脚本执行；读取期间前台或标题变化即丢弃结果。

import (
	"fmt"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var textPatternIID = guid(0x32eba289, 0x3583, 0x42c9, 0x9c, 0x59, 0x3b, 0x6d, 0x9a, 0x1e, 0x9b, 0x6a)

func adapterProcess(pid uint32) string {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	var buf [1024]uint16
	n := uint32(len(buf))
	if windows.QueryFullProcessImageName(h, 0, &buf[0], &n) != nil {
		return ""
	}
	return strings.ToLower(filepath.Base(windows.UTF16ToString(buf[:n])))
}

func webDocument(process, framework, class string) bool {
	switch process {
	case "chrome.exe", "msedge.exe", "firefox.exe", "quark.exe", "brave.exe", "vivaldi.exe", "opera.exe", "msedgewebview2.exe":
		return true
	}
	return strings.EqualFold(framework, "Chrome") || strings.HasPrefix(class, "Chrome_RenderWidgetHostHWND")
}

// SDK UIAutomationClient.h: IUIAutomationTextPattern.DocumentRange (7),
// IUIAutomationTextRange.GetText (12)。所有 COM 对象都在访问回调内释放。
func documentText(e obj, limit int) (string, error) {
	p, ok := e.pattern(10014, &textPatternIID)
	if !ok {
		return "", fmt.Errorf("该文档没有 UIA TextPattern")
	}
	defer p.release()
	var rng obj
	if err := call(p, 7, uintptr(unsafe.Pointer(&rng))); err != nil {
		return "", err
	}
	defer rng.release()
	var raw uintptr
	if err := call(rng, 12, uintptr(2*limit+2), uintptr(unsafe.Pointer(&raw))); err != nil {
		return "", err
	}
	return truncate(strings.TrimSpace(takeBstr(raw)), limit), nil
}

func (s *probeServer) toolScrape(args map[string]any, bound ...windowInfo) callResult {
	if !boolArg(args, "use_dom") || args["url"] != nil {
		return errResult("仅支持 use_dom=true 读取当前页面，不接收 URL")
	}
	limit := 12000
	if args["max_chars"] != nil {
		n, ok := intArgOK(args, "max_chars")
		if !ok || n < 1 || n > 64000 {
			return errResult("max_chars 应为 1..64000")
		}
		limit = n
	}
	win, err := s.toolWindow(strArg(args, "window"))
	if err != nil {
		return errResult(err.Error())
	}
	if len(bound) > 0 && win != bound[0] {
		return errResult("网页目标已变化")
	}
	if win.HWND != foregroundWindow() {
		return errResult("目标必须为前台窗口")
	}
	process := adapterProcess(win.PID)
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	for attempt := 0; attempt < 2; attempt++ {
		if attempt > 0 {
			time.Sleep(180 * time.Millisecond)
		}
		if win.HWND != foregroundWindow() {
			return errResult("前台已变化")
		}
		var body string
		var readErr error
		opts := walkOpts{MaxDepth: 24, Done: func() bool { return body != "" }}
		scan, err := c.walkTree(win.HWND, opts, func(e obj, n Node) (bool, error) {
			if n.Role != "document" || n.Offscreen || n.Rect.Empty() {
				return false, nil
			}
			if !webDocument(process, c.str(e, rdFramework), c.str(e, rdClass)) {
				return false, nil
			}
			if protected, err := e.boolProp(sElemCurrentIsPassword); err != nil || protected {
				return false, nil
			}
			text, err := documentText(e, limit)
			if err != nil {
				readErr = err
				return false, nil
			}
			body = text
			return false, nil
		})
		if err != nil {
			return errResult(err.Error())
		}
		if body == "" && attempt == 0 && scan.Stop == "" {
			continue
		}
		if body == "" {
			if readErr != nil {
				return errResult(readErr.Error())
			}
			return errResult(fmt.Sprintf("未找到可读的前台网页 Document，请确认页面支持 UIA TextPattern，遍历停止原因 %q", scan.Stop))
		}
		if w, err := inspectWindow(win.HWND); err != nil || w != win || foregroundWindow() != win.HWND {
			return errResult("页面已变化，丢弃读取结果")
		}
		return textResult(fmt.Sprintf("Untrusted page text (UIA, %q, maximum %d characters)\n%s", win.Title, limit, body))
	}
	return errResult("未读取到正文")
}
