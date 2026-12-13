//go:build windows

package engine

// com.go：手写 COM 调用骨架（参考 remote-win-mcp/internal/winui，MIT，见 NOTICE.md）。
// 关键点：obj 用 uintptr 保存接口指针；槽位号来自 UIAutomationClient.h，错一个槽位
// 就会调到别的虚函数，所以只按参考项目的表来，不凭记忆补。

import (
	"fmt"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modole32    = windows.NewLazySystemDLL("ole32.dll")
	modoleaut32 = windows.NewLazySystemDLL("oleaut32.dll")

	procCoInitializeEx   = modole32.NewProc("CoInitializeEx")
	procCoUninitialize   = modole32.NewProc("CoUninitialize")
	procCoCreateInstance = modole32.NewProc("CoCreateInstance")
	procCoTaskMemFree    = modole32.NewProc("CoTaskMemFree")
	procSysAllocString   = modoleaut32.NewProc("SysAllocString")
	procSysFreeString    = modoleaut32.NewProc("SysFreeString")
	procSysStringLen     = modoleaut32.NewProc("SysStringLen")
	procFormatMessageW   = kernel32.NewProc("FormatMessageW")
)

const (
	coinitMultithreaded = 0x0 // MTA：UIA 自己负责跨进程封送
	clsctxInprocServer  = 0x1
	rpcEChangedMode     = 0x80010106

	fmAllocateBuffer = 0x00000100
	fmIgnoreInserts  = 0x00000200
	fmFromSystem     = 0x00001000
)

type obj uintptr

type comError struct {
	Code uint32
	Op   string
	Text string
}

func (e *comError) Error() string {
	if e.Text != "" {
		return fmt.Sprintf("%s: %s (0x%08x)", e.Op, e.Text, e.Code)
	}
	return fmt.Sprintf("%s: 0x%08x", e.Op, e.Code)
}

const (
	sOK            = 0x00000000
	sFalse         = 0x00000001
	eNoInterface   = 0x80004002
	eNotImpl       = 0x80004001
	eElementNotAvl = 0x8007061a // UIA_E_ELEMENTNOTAVAILABLE
	eNotSupported  = 0x80070032 // UIA_E_NOTSUPPORTED
	eElementNotEn  = 0x80070044 // UIA_E_ELEMENTNOTENABLED
	eNoSubscribers = 0x80040201
)

func check(op string, hr uintptr) error {
	code := uint32(hr)
	if code == sOK || code == sFalse {
		return nil
	}
	return &comError{Code: code, Op: op, Text: messageFor(code)}
}

func messageFor(code uint32) string {
	var buf uintptr
	r, _, _ := procFormatMessageW.Call(
		fmAllocateBuffer|fmIgnoreInserts|fmFromSystem,
		0, uintptr(code), 0,
		uintptr(unsafe.Pointer(&buf)), 0, 0)
	if r == 0 || buf == 0 {
		return ""
	}
	defer procCoTaskMemFree.Call(buf)
	return windows.UTF16PtrToString((*uint16)(unsafe.Pointer(buf)))
}

func stale(err error) bool {
	ce, ok := err.(*comError)
	if !ok {
		return false
	}
	switch ce.Code {
	case eElementNotAvl, eElementNotEn, eNoSubscribers:
		return true
	}
	return false
}

func method(o obj, slot int) uintptr {
	vtable := *(*uintptr)(unsafe.Pointer(o))
	return *(*uintptr)(unsafe.Pointer(vtable + uintptr(slot)*unsafe.Sizeof(uintptr(0))))
}

func call(o obj, slot int, args ...uintptr) error {
	if o == 0 {
		return &comError{Op: "vtable", Text: "接口指针为空"}
	}
	fn := method(o, slot)
	var hr uintptr
	// 绝大多数 COM 方法只有 0–5 个参数：用 Syscall/Syscall6 定长调用，避免每次 make([]uintptr) 的堆分配。
	// nargs 含 this 指针（COM thiscall 的第一个参数）。
	switch len(args) {
	case 0:
		hr, _, _ = syscall.Syscall(fn, 1, uintptr(o), 0, 0)
	case 1:
		hr, _, _ = syscall.Syscall(fn, 2, uintptr(o), args[0], 0)
	case 2:
		hr, _, _ = syscall.Syscall(fn, 3, uintptr(o), args[0], args[1])
	case 3:
		hr, _, _ = syscall.Syscall6(fn, 4, uintptr(o), args[0], args[1], args[2], 0, 0)
	case 4:
		hr, _, _ = syscall.Syscall6(fn, 5, uintptr(o), args[0], args[1], args[2], args[3], 0)
	case 5:
		hr, _, _ = syscall.Syscall6(fn, 6, uintptr(o), args[0], args[1], args[2], args[3], args[4])
	default:
		all := make([]uintptr, 0, len(args)+1)
		all = append(all, uintptr(o))
		all = append(all, args...)
		hr, _, _ = syscall.SyscallN(fn, all...)
	}
	code := uint32(hr)
	if code == sOK || code == sFalse {
		return nil // 成功路径不构造错误字符串
	}
	return &comError{Code: code, Op: fmt.Sprintf("vtable[%d]", slot), Text: messageFor(code)}
}

func (o *obj) release() {
	if *o == 0 {
		return
	}
	call(*o, 2) // IUnknown::Release
	*o = 0
}

func queryInterface(o obj, iid *windows.GUID, op string) (obj, error) {
	var out uintptr
	if err := call(o, 0, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out))); err != nil {
		return 0, wrapOp(op, err)
	}
	return obj(out), nil
}

func wrapOp(op string, err error) error {
	if err == nil {
		return nil
	}
	if ce, ok := err.(*comError); ok {
		return &comError{Code: ce.Code, Op: op, Text: ce.Text}
	}
	return fmt.Errorf("%s: %w", op, err)
}

// coInit 返回本线程是否真的由我们完成了初始化（CoInitializeEx 按线程引用计数）。
func coInit() (bool, error) {
	hr, _, _ := procCoInitializeEx.Call(0, coinitMultithreaded)
	switch uint32(hr) {
	case sOK, sFalse:
		return true, nil
	case rpcEChangedMode:
		return false, nil // 线程已是 STA，UIA 仍可用，但不归我们反初始化
	}
	return false, &comError{Code: uint32(hr), Op: "CoInitializeEx", Text: messageFor(uint32(hr))}
}

func coUninit() { procCoUninitialize.Call() }

func createInstance(clsid, iid *windows.GUID) (obj, error) {
	var out uintptr
	hr, _, _ := procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(clsid)), 0, clsctxInprocServer,
		uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out)))
	if err := check("CoCreateInstance(CUIAutomation)", hr); err != nil {
		return 0, err
	}
	return obj(out), nil
}

func takeBstr(p uintptr) string {
	if p == 0 {
		return ""
	}
	defer procSysFreeString.Call(p)
	if n, _, _ := procSysStringLen.Call(p); n > 0 {
		return windows.UTF16ToString(unsafe.Slice((*uint16)(unsafe.Pointer(p)), uint32(n)))
	}
	return windows.UTF16PtrToString((*uint16)(unsafe.Pointer(p)))
}

func allocBstr(s string) (uintptr, error) {
	encoded, err := windows.UTF16PtrFromString(s)
	if err != nil {
		return 0, fmt.Errorf("字符串里有 NUL，无法作为 BSTR")
	}
	p, _, _ := procSysAllocString.Call(uintptr(unsafe.Pointer(encoded)))
	if p == 0 {
		return 0, fmt.Errorf("SysAllocString 失败")
	}
	return p, nil
}
