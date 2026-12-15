//go:build windows

package winutil

import (
	"sync"
	"time"
)

// imeRepairMinGap 是同一窗口两次动作的最小间隔，避免快速切换窗口时连续打断输入。
const imeRepairMinGap = 150 * time.Millisecond

// IMERepairKind 是守卫的判定结论；抽成纯函数便于表驱动测试。
type IMERepairKind int

const (
	IMERepairOK          IMERepairKind = iota // 该动作：焦点在主 webview 子窗口上，属于坏态
	imeNoForeground                           // 前台已不是本窗口（用户切走了），不抢
	imeNoFocus                                // 焦点在别的线程/进程队列里
	imeFocusOnHost                            // 焦点在宿主窗口自己身上：Tab 出页面的交接态
	imeFocusInOwnProcess                      // 焦点窗口属于本进程：内嵌浏览器控件等，不抢
	imeFocusElsewhere                         // 焦点在本窗口之外的窗口
)

func (k IMERepairKind) String() string {
	switch k {
	case IMERepairOK:
		return "ok"
	case imeNoForeground:
		return "前台已切换"
	case imeNoFocus:
		return "焦点不在本线程"
	case imeFocusOnHost:
		return "焦点在宿主窗口(Tab交接态)"
	case imeFocusInOwnProcess:
		return "焦点在本进程的其它控件(内嵌浏览器等)"
	case imeFocusElsewhere:
		return "焦点在其它窗口"
	}
	return "未知"
}

// IMERepairInput 汇总一次判定所需的全部事实；都是纯数据，便于表驱动单测。
type IMERepairInput struct {
	Foreground  uintptr // GetForegroundWindow()
	Focus       uintptr // GetFocus()
	Hwnd        uintptr // 本窗口
	RootOfFocus uintptr // GetAncestor(Focus, GA_ROOT)
	FocusPid    uint32  // 焦点窗口所属进程
	SelfPid     uint32  // 本进程 pid
}

// DecideIMERepair 判断是否该重新送焦点。
//
// 口径全部来自实测（Win10 22H2 + 微软拼音）：
//   - 坏态：焦点落在主 webview 的 Chrome_WidgetWin_1，它属于 msedgewebview2 进程（pid≠本进程），
//     根祖先正是宿主窗口 → 该动作；
//   - Tab 出页面：焦点停在宿主窗口自己身上（日志里出现过「焦点=WailsWebviewWindow」）→ 不动；
//   - 内嵌浏览器标签：它的控件窗口 Chrome_WidgetWin_0 由**本进程**创建（pid=本进程），
//     与主 webview 分属不同进程——用 pid 就能区分，不必去查浏览器实例表。
func DecideIMERepair(in IMERepairInput) IMERepairKind {
	if in.Hwnd == 0 {
		return imeFocusElsewhere
	}
	if in.Foreground != in.Hwnd {
		return imeNoForeground
	}
	if in.Focus == 0 {
		return imeNoFocus
	}
	if in.Focus == in.Hwnd {
		return imeFocusOnHost
	}
	if in.SelfPid != 0 && in.FocusPid == in.SelfPid {
		return imeFocusInOwnProcess
	}
	if in.RootOfFocus != in.Hwnd {
		return imeFocusElsewhere
	}
	return IMERepairOK
}

// IMERepairState 记录单窗口的防抖状态。
type IMERepairState struct {
	mu      sync.Mutex
	last    time.Time // 上次动作成功时刻
	pending bool      // 已排了一次动作、尚未落定
}

// Claim 在排队前占位：过密或已有待执行的动作时返回 false。
// 只占位不记账——动作失败要能被下一个激活事件重试。
func (s *IMERepairState) Claim(now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pending {
		return false
	}
	if !s.last.IsZero() && now.Sub(s.last) < imeRepairMinGap {
		return false
	}
	s.pending = true
	return true
}

// Settle 在一次尝试后落定：成功则记账，失败只释放占位。
// at 由调用方给，与 Claim **同一时间源**——否则测试里 Claim 用注入时间、Settle 用真实时钟，
// 两边差几微秒就会让 `Claim(now+minGap)` 卡在边界上（实测必红：差值 = minGap-δ < minGap）。
func (s *IMERepairState) Settle(ok bool, at time.Time) {
	s.mu.Lock()
	s.pending = false
	if ok {
		s.last = at
	}
	s.mu.Unlock()
}
