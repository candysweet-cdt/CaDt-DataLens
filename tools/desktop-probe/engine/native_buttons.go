//go:build windows

package engine

// native_buttons.go：只读的传统 Windows 按钮标题查询。不会生成可执行编号。
// 文本来自按钮 HWND，不能等同于 UIA 的 AccessibleName，故由调用方显式选择。

import (
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	probeEnumChildren = user32.NewProc("EnumChildWindows")
	probeClassName    = user32.NewProc("GetClassNameW")
	probeEnabled      = user32.NewProc("IsWindowEnabled")
	probeIsChild      = user32.NewProc("IsChild")
	probeWindowStyle  = user32.NewProc("GetWindowLongW")
)

func nativeClass(h uintptr) string {
	var buf [256]uint16
	probeClassName.Call(h, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return strings.ToLower(windows.UTF16ToString(buf[:]))
}

func pushButton(class string, style uint32) bool {
	return (class == "button" || strings.HasPrefix(class, "windowsforms10.button.")) && (style&15 <= 1 || style&15 == 11) // BS_OWNERDRAW 是 WinForms Button 的常见样式
}

const nativeScanBudget = 2000

// MCP 串行处理请求，EnumChildWindows 在调用线程同步回调。
type buttonScan struct {
	win     windowInfo
	query   findOpts
	until   time.Time
	visited int
	hits    []Node
	form    *formScan
	err     error
}

var buttonScans sync.Map
var scanToken atomic.Uintptr
var buttonEnumCallback = windows.NewCallback(func(h, token uintptr) uintptr {
	v, ok := buttonScans.Load(token)
	if !ok {
		return 0
	}
	scan := v.(*buttonScan)
	scan.visited++
	if scan.visited > nativeScanBudget || time.Now().After(scan.until) {
		scan.err = fmt.Errorf("按钮扫描超出预算")
		return 0
	}
	class := nativeClass(h)
	style, _, _ := probeWindowStyle.Call(h, ^uintptr(15))
	if scan.form != nil {
		scan.form.collect(h, class, uint32(style), scan.win.PID)
		return 1
	}
	if !pushButton(class, uint32(style)) {
		return 1
	}
	visible, _, _ := procIsWindowVisible.Call(h)
	enabled, _, _ := probeEnabled.Call(h)
	if visible == 0 || enabled == 0 {
		return 1
	}
	w, err := inspectWindow(h)
	if err != nil || w.PID != scan.win.PID {
		return 1
	}
	name := strings.TrimSpace(w.Title)
	if name == "" {
		return 1
	}
	n := Node{HWND: h, Name: name, Role: "button", Enabled: true, Rect: Rect{w.Rect.Left, w.Rect.Top, w.Rect.width(), w.Rect.height()}}
	if !n.Rect.Empty() && scan.query.match(n) {
		scan.hits = append(scan.hits, n)
		if len(scan.hits) >= scan.query.Max {
			return 0
		}
	}
	return 1
})

func nativeButtons(win windowInfo, f findOpts) ([]Node, error) {
	if err := f.compile(); err != nil {
		return nil, err
	}
	scan := &buttonScan{win: win, query: f, until: time.Now().Add(2 * time.Second)}
	if err := scan.enumerate(); err != nil {
		return nil, err
	}
	return scan.hits, nil
}

func (scan *buttonScan) enumerate() error {
	win := scan.win
	token := scanToken.Add(1)
	buttonScans.Store(token, scan)
	defer buttonScans.Delete(token)
	probeEnumChildren.Call(win.HWND, buttonEnumCallback, token)
	if scan.err != nil {
		return scan.err
	}
	if w, err := inspectWindow(win.HWND); err != nil || w != win {
		return fmt.Errorf("窗口已变化，请重新查询")
	}
	return nil
}

// 原生清单不推断 UIA 层级、顺序或唯一性。超预算时拒绝返回部分清单。
func nativeInventory(args map[string]any, selectors ...func(string) (windowInfo, error)) callResult {
	for key := range args {
		if key != "window" && key != "native_buttons" {
			return errResult("原生按钮清单仅接受 window 和 native_buttons")
		}
	}
	if raw, given := args["window"]; given {
		if _, ok := raw.(string); !ok {
			return errResult("window 必须为字符串")
		}
	}
	lookup := toolWindow
	if len(selectors) != 0 {
		lookup = selectors[0]
	}
	win, err := lookup(strArg(args, "window"))
	if err != nil {
		return errResult(err.Error())
	}
	// 让枚举自然结束，访问第 2001 个子窗口时由扫描预算统一报错。
	nodes, err := nativeButtons(win, findOpts{Max: nativeScanBudget + 1})
	if err != nil {
		return errResult(err.Error())
	}
	return textResult(formatNativeInventory(win.Title, nodes))
}

func formatNativeInventory(title string, nodes []Node) string {
	var out strings.Builder
	fmt.Fprintf(&out, "Native buttons only (Win32 captions, read only, no UIA order) window=%q count=%d", title, len(nodes))
	for _, n := range nodes {
		out.WriteByte('\n')
		out.WriteString(formatNode(n))
	}
	return out.String()
}
