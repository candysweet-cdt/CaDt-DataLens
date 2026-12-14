//go:build windows

package browser

// browser_events_windows.go：自建 COM 事件处理器，给隐藏式只读浏览器挂 WebView2 的事件闸。
//
// 封装层（third_party/go-webview2）只为一部分事件生成了 Go 处理器；ScriptDialogOpening /
// DownloadStarting / NavigationStarting 这些只有 vtbl 槽位可用。这里按 browser_com_windows.go
// 的「槽位直调 + 自建 handler」模式补齐：所有事件处理器接口的 vtable 布局相同
// （IUnknown + Invoke），一个实现通吃。槽位号与接口标识已对照微软 SDK 的 WebView2.h
// （1.0.2903.40）逐个核对，不要凭记忆改。

import (
	"fmt"
	"syscall"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

// ICoreWebView2 及其扩展接口的槽位（官方 IDL 顺序：IUnknown 3 个之后依次编号）。
const (
	wvSlotAddNavigationStarting      = 7
	wvSlotAddFrameNavigationStarting = 17
	// ICoreWebView2_2 的方法从 61 起；_3 从 68 起；_4 的前两个是 FrameCreated。
	wvSlot4AddDownloadStarting = 75
	// 事件参数对象
	wvNavStartingSlotGetUri           = 3
	wvNavStartingSlotGetNavigationID  = 9
	wvNavStartingSlotPutCancel        = 8
	wvNavCompletedSlotGetNavigationID = 5 // NavigationCompletedEventArgs：IsSuccess 3 / WebErrorStatus 4 / NavigationId 5
	wvDownloadStartingSlotPutCancel   = 5
	// wvVtblSlots 是 vtable 槽位切片的长度：覆盖到 ICoreWebView2_20 以后仍绰绰有余。
	wvVtblSlots = 192
)

// 接口标识（WebView2.h 的 MIDL_INTERFACE 值）。对话框不在这里：alert / confirm / prompt 走
// 设置项 AreDefaultScriptDialogsEnabled=false 抑制（阶段 0 实测：挂一个什么都不做的
// ScriptDialogOpening 处理器并不能抑制），没有对应的处理器与 IID。
var (
	wvIIDCoreWebView2_4 = windows.GUID{Data1: 0x20D02D59, Data2: 0x6DF2, Data3: 0x42DC, Data4: [8]byte{0xBD, 0x06, 0xF9, 0x8A, 0x69, 0x4B, 0x13, 0x02}}

	wvIIDDownloadStartingEventHandler        = windows.GUID{Data1: 0xEFEDC989, Data2: 0xC396, Data3: 0x41CA, Data4: [8]byte{0x83, 0xF7, 0x07, 0xF8, 0x45, 0xA5, 0x57, 0x24}}
	wvIIDNavigationStartingEventHandler      = windows.GUID{Data1: 0x9ADBE429, Data2: 0xF36D, Data3: 0x432B, Data4: [8]byte{0x9D, 0xDC, 0xF8, 0x88, 0x1F, 0xBD, 0x76, 0xE3}}
	wvIIDFrameNavigationStartingEventHandler = windows.GUID{Data1: 0xE79908BF, Data2: 0x2D5D, Data3: 0x4968, Data4: [8]byte{0x83, 0xDB, 0x26, 0x3F, 0xEA, 0x2C, 0x1D, 0xA3}}
)

// ---- 任意接口指针上的槽位直调 ----

// wvVtblSlot 取任意 COM 接口指针的第 slot 个 vtable 槽位。
// 不限于 ICoreWebView2 的前 64 个：扩展接口（ICoreWebView2_2 起）要用同样的方式调。
// 注意扩展接口必须先 wvQueryInterface 拿到它自己的指针——对象可能给每个接口单独一张 vtable。
func wvVtblSlot(p unsafe.Pointer, slot int) uintptr {
	vt := *(**uintptr)(p) // 接口对象首字段即 vtable 指针（COM 标准）
	return unsafe.Slice((*uintptr)(unsafe.Pointer(vt)), wvVtblSlots)[slot]
}

// wvQueryInterface 按 IID 取接口（引用计数 +1，调用方用完 wvRelease）；失败返回 nil。
func wvQueryInterface(p unsafe.Pointer, iid windows.GUID) unsafe.Pointer {
	var out unsafe.Pointer
	hr, _, _ := syscall.SyscallN(wvVtblSlot(p, 0), uintptr(p), uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&out)))
	if int32(hr) < 0 || out == nil {
		return nil
	}
	return out
}

// wvRelease 释放一次接口引用（IUnknown::Release）。
func wvRelease(p unsafe.Pointer) {
	syscall.SyscallN(wvVtblSlot(p, 2), uintptr(p))
}

// wvSlotStringOut 调用任意接口上「返回 LPWSTR」的槽位并释放返回的内存。
func wvSlotStringOut(p unsafe.Pointer, slot int) (string, error) {
	var ptr *uint16
	hr, _, _ := syscall.SyscallN(wvVtblSlot(p, slot), uintptr(p), uintptr(unsafe.Pointer(&ptr)))
	if int32(hr) < 0 {
		return "", fmt.Errorf("0x%08x", uint32(hr))
	}
	if ptr == nil {
		return "", nil
	}
	n, _, _ := procBrowserLstrlenW.Call(uintptr(unsafe.Pointer(ptr)))
	s := syscall.UTF16ToString(unsafe.Slice(ptr, int(n)))
	procBrowserCoTaskMemFree.Call(uintptr(unsafe.Pointer(ptr)))
	return s, nil
}

// wvSlotPutBool 调用任意接口上「写 BOOL 属性」的槽位。
func wvSlotPutBool(p unsafe.Pointer, slot int, value bool) error {
	var v int32
	if value {
		v = 1
	}
	hr, _, _ := syscall.SyscallN(wvVtblSlot(p, slot), uintptr(p), uintptr(v))
	if int32(hr) < 0 {
		return fmt.Errorf("0x%08x", uint32(hr))
	}
	return nil
}

// wvSlotU64Out 调用任意接口上「返回 64 位整数」的槽位（NavigationId 是 UINT64）。
func wvSlotU64Out(p unsafe.Pointer, slot int) (uint64, error) {
	var v uint64
	hr, _, _ := syscall.SyscallN(wvVtblSlot(p, slot), uintptr(p), uintptr(unsafe.Pointer(&v)))
	if int32(hr) < 0 {
		return 0, fmt.Errorf("0x%08x", uint32(hr))
	}
	return v, nil
}

// wvNavCompletedID 取 NavigationCompletedEventArgs 的 NavigationId——与这次导航在 NavigationStarting
// 里报出的是同一个值，用它把完成事件关联到发起它的那次调用上。
func wvNavCompletedID(args *edge.ICoreWebView2NavigationCompletedEventArgs) (uint64, error) {
	return wvSlotU64Out(unsafe.Pointer(args), wvNavCompletedSlotGetNavigationID)
}

// ---- 自建事件处理器 ----

type browserEventVtbl struct {
	queryInterface uintptr
	addRef         uintptr
	release        uintptr
	invoke         uintptr
}

// browserEventHandler 是挂到 WebView2 add_* 上的最小事件处理器。
//
// 存活期：经 browserHandlerRegister 登记，引用数归零之前 GC 不会回收它——原生侧在
// add_* 之后一直握着它的地址，登记表里那一份引用由隐藏实例在正常关闭之后放掉
// （browserHandlerReleaseAll）。此前有 COM 回调 panic 闪退的教训，Invoke 里兜 recover。
type browserEventHandler struct {
	vtbl     *browserEventVtbl
	iid      windows.GUID
	logf     func(level, format string, args ...any)
	onInvoke func(sender, args uintptr)
	onArgs   func(args unsafe.Pointer) // callback-scoped COM argument, never retained
}

var browserEventVtblStatic = browserEventVtbl{
	queryInterface: windows.NewCallback(browserEventHandlerQueryInterface),
	addRef:         windows.NewCallback(browserHandlerAddRef),
	release:        windows.NewCallback(browserHandlerRelease),
	invoke:         windows.NewCallback(browserEventHandlerInvoke),
}

// newBrowserEventHandler 造一个事件处理器（尚未登记到任何事件）。
// onInvoke 为 nil 表示「只登记、不做事」。对话框抑制并不靠它（见上面的接口标识说明），
// 目前每一处都传了实际的处理函数。
func newBrowserEventHandler(iid windows.GUID, logf func(level, format string, args ...any), onInvoke func(sender, args uintptr)) *browserEventHandler {
	h := &browserEventHandler{vtbl: &browserEventVtblStatic, iid: iid, logf: logf, onInvoke: onInvoke}
	browserHandlerRegister(h, uintptr(unsafe.Pointer(h)))
	return h
}

// browserEventHandlerQueryInterface 只认 IUnknown 与本处理器自己的接口。
// 别的 IID 一律 E_NOINTERFACE：答了「是」，原生就会按那张 vtable 的布局来调。
func browserEventHandlerQueryInterface(this, refiid, object uintptr) uintptr {
	if refiid == 0 || object == 0 {
		return 0x80004003 // E_POINTER
	}
	result := (*uintptr)(unsafe.Pointer(object))
	*result = 0
	// 先确认对象还登记着再读它的字段：已放掉引用的对象可能早被 GC 回收了
	if browserHandlerAddRef(this) == 0 {
		return 0x80004002 // E_NOINTERFACE
	}
	browserHandlerRelease(this)
	h := (*browserEventHandler)(unsafe.Pointer(this))
	g := *(*windows.GUID)(unsafe.Pointer(refiid))
	if g != browserIUnknownGUID && g != h.iid {
		return 0x80004002 // E_NOINTERFACE
	}
	browserHandlerAddRef(this)
	*result = this
	return 0
}

func browserEventHandlerInvoke(h *browserEventHandler, sender uintptr, args unsafe.Pointer) uintptr {
	defer func() {
		if r := recover(); r != nil {
			if h.logf != nil {
				h.logf("WARN", "浏览器事件回调 panic（已忽略）：%v", r)
			}
		}
	}()
	if h.onArgs != nil {
		h.onArgs(args)
	} else if h.onInvoke != nil {
		h.onInvoke(sender, uintptr(args))
	}
	return 0
}

// wvAddHandler 直调接口上的 add_* 槽位登记事件处理器；登记失败时放掉登记表里的引用。
// 接口指针 p 可以是 ICoreWebView2，也可以是 wvQueryInterface 取到的扩展接口。
func wvAddHandler(p unsafe.Pointer, slot int, h *browserEventHandler) error {
	var token int64
	hr, _, _ := syscall.SyscallN(wvVtblSlot(p, slot), uintptr(p), uintptr(unsafe.Pointer(h)), uintptr(unsafe.Pointer(&token)))
	if int32(hr) < 0 {
		browserHandlerRelease(uintptr(unsafe.Pointer(h)))
		return fmt.Errorf("登记事件处理器（槽位 %d）失败 0x%08x", slot, uint32(hr))
	}
	return nil
}

// browserHandlerReleaseAll 放掉一组事件处理器在登记表里的引用（实例关闭之后调用）。
func browserHandlerReleaseAll(hs []*browserEventHandler) {
	for _, h := range hs {
		if h != nil {
			browserHandlerRelease(uintptr(unsafe.Pointer(h)))
		}
	}
}

// wvAddDownloadCancel 登记 DownloadStarting 并一律取消（ICoreWebView2_4）。
// 不挂这个处理器时，带 Content-Disposition: attachment 的响应会**默认落到用户的下载目录**
// （阶段 0 实测）——隐藏页面绝不能往用户磁盘里写东西。
func wvAddDownloadCancel(wv *edge.ICoreWebView2, h *browserEventHandler) error {
	p := wvQueryInterface(unsafe.Pointer(wv), wvIIDCoreWebView2_4)
	if p == nil {
		browserHandlerReleaseAll([]*browserEventHandler{h})
		return fmt.Errorf("当前 WebView2 运行时不支持 ICoreWebView2_4（无法拦截下载）")
	}
	defer wvRelease(p)
	return wvAddHandler(p, wvSlot4AddDownloadStarting, h)
}
