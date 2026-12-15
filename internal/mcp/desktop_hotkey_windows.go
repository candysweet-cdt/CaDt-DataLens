//go:build windows

// desktop_hotkey_windows.go：控制会话期间宿主级的 Ctrl+Alt+F10 急停监听。
//
// 用 WH_KEYBOARD_LL 低级键盘钩子而不是 RegisterHotKey：
//  1. Worker 自己在写操作期间仍会 RegisterHotKey 同一组合键（独立使用 Worker、或宿主未
//     接反馈层时的兜底）；同一组合键重复注册会失败，钩子不占用注册名，两者可共存；
//  2. 宿主钩子覆盖整个控制会话——AI 思考、只读观察与 Worker 空闲回收期间都生效，
//     而不只是单次写操作的那一小段时间。
//
// 钩子回调只识别 Ctrl+Alt+F10 并吞掉该组合键；触发后回调在独立 goroutine 执行，不阻塞
// 钩子线程的消息循环。停止时向监听线程 PostThreadMessage(WM_QUIT) 退出并卸载钩子。
package mcp

import (
	"errors"
	"fmt"
	"runtime"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	desktopWhKeyboardLL   = 13
	desktopWmKeyDown      = 0x0100
	desktopWmKeyUp        = 0x0101
	desktopWmSysKeyDown   = 0x0104
	desktopWmSysKeyUp     = 0x0105
	desktopWmQuit         = 0x0012
	desktopVkF10          = 0x79
	desktopVkControl      = 0x11
	desktopVkMenu         = 0x12
	desktopStopWaitBudget = time.Second
)

var (
	user32Hotkey           = windows.NewLazySystemDLL("user32.dll")
	procSetWindowsHookExW  = user32Hotkey.NewProc("SetWindowsHookExW")
	procUnhookWindowsHook  = user32Hotkey.NewProc("UnhookWindowsHookEx")
	procCallNextHookExHot  = user32Hotkey.NewProc("CallNextHookEx")
	procGetMessageWHot     = user32Hotkey.NewProc("GetMessageW")
	procTranslateMessage   = user32Hotkey.NewProc("TranslateMessage")
	procDispatchMessageWH  = user32Hotkey.NewProc("DispatchMessageW")
	procPeekMessageWHot    = user32Hotkey.NewProc("PeekMessageW")
	procGetAsyncKeyState   = user32Hotkey.NewProc("GetAsyncKeyState")
	procPostThreadMessageW = user32Hotkey.NewProc("PostThreadMessageW")

	kernel32Hotkey         = windows.NewLazySystemDLL("kernel32.dll")
	procGetModuleHandleW   = kernel32Hotkey.NewProc("GetModuleHandleW")
	procGetCurrentThreadID = kernel32Hotkey.NewProc("GetCurrentThreadId")
)

type desktopKbdHookStruct struct {
	vkCode    uint32
	scanCode  uint32
	flags     uint32
	time      uint32
	extraInfo uintptr
}

type desktopHotkeyMSG struct {
	hwnd     uintptr
	message  uint32
	wParam   uintptr
	lParam   uintptr
	time     uint32
	pt       struct{ x, y int32 }
	lPrivate uint32
}

var (
	desktopHotkeyMu       sync.Mutex
	desktopHotkeyCallback func()
	desktopHotkeyDown     atomic.Bool
	desktopHotkeyProcAddr = windows.NewCallback(desktopHotkeyProc)
)

func desktopHotkeyProc(nCode, wParam, lParam uintptr) uintptr {
	if int32(nCode) == 0 && lParam != 0 {
		kb := (*desktopKbdHookStruct)(unsafe.Pointer(lParam))
		if kb.vkCode == desktopVkF10 {
			down := wParam == desktopWmKeyDown || wParam == desktopWmSysKeyDown
			if down {
				if desktopCtrlAltDown() {
					if desktopHotkeyDown.CompareAndSwap(false, true) {
						desktopHotkeyMu.Lock()
						cb := desktopHotkeyCallback
						desktopHotkeyMu.Unlock()
						if cb != nil {
							go cb()
						}
					}
					return 1 // 吞掉急停组合键，免得前台应用再处理 F10
				}
			} else if wParam == desktopWmKeyUp || wParam == desktopWmSysKeyUp {
				if desktopHotkeyDown.Swap(false) {
					return 1
				}
			}
		}
	}
	r, _, _ := procCallNextHookExHot.Call(0, nCode, wParam, lParam)
	return r
}

func desktopAsyncKeyDown(vk uintptr) bool {
	r, _, _ := procGetAsyncKeyState.Call(vk)
	return r&0x8000 != 0
}

// desktopCtrlAltDown 同时认通用与左右键码（左/右 Ctrl、Alt 任一侧按下都算）。
func desktopCtrlAltDown() bool {
	ctrl := desktopAsyncKeyDown(desktopVkControl) || desktopAsyncKeyDown(0xA2) || desktopAsyncKeyDown(0xA3)
	alt := desktopAsyncKeyDown(desktopVkMenu) || desktopAsyncKeyDown(0xA4) || desktopAsyncKeyDown(0xA5)
	return ctrl && alt
}

// StartDesktopHotkey 为一次控制会话安装宿主级 Ctrl+Alt+F10 急停监听。
// 同一进程同一时间只允许一个；返回幂等的停止函数（卸载钩子并结束监听线程）。
func StartDesktopHotkey(onStop func()) (func(), error) {
	if onStop == nil {
		return nil, errors.New("缺少急停回调")
	}
	desktopHotkeyMu.Lock()
	if desktopHotkeyCallback != nil {
		desktopHotkeyMu.Unlock()
		return nil, errors.New("Ctrl+Alt+F10 急停监听已在运行")
	}
	desktopHotkeyCallback = onStop
	desktopHotkeyMu.Unlock()
	desktopHotkeyDown.Store(false)

	ready := make(chan error, 1)
	done := make(chan struct{})
	var threadID atomic.Uint32
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)
		var msg desktopHotkeyMSG
		// 先取一次消息确保线程消息队列已创建，再安装钩子。
		procPeekMessageWHot.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 0)
		hmod, _, _ := procGetModuleHandleW.Call(0)
		hook, _, callErr := procSetWindowsHookExW.Call(desktopWhKeyboardLL, desktopHotkeyProcAddr, hmod, 0)
		if hook == 0 {
			desktopHotkeyMu.Lock()
			desktopHotkeyCallback = nil
			desktopHotkeyMu.Unlock()
			ready <- fmt.Errorf("SetWindowsHookExW(WH_KEYBOARD_LL) 失败：%v", callErr)
			return
		}
		defer procUnhookWindowsHook.Call(hook)
		tid, _, _ := procGetCurrentThreadID.Call()
		threadID.Store(uint32(tid))
		ready <- nil
		for {
			r, _, _ := procGetMessageWHot.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
			if r == 0 || r == ^uintptr(0) {
				return // WM_QUIT（停止）或消息循环错误
			}
			procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
			procDispatchMessageWH.Call(uintptr(unsafe.Pointer(&msg)))
		}
	}()
	if err := <-ready; err != nil {
		<-done
		return nil, err
	}
	var once sync.Once
	stop := func() {
		once.Do(func() {
			desktopHotkeyMu.Lock()
			desktopHotkeyCallback = nil
			desktopHotkeyMu.Unlock()
			desktopHotkeyDown.Store(false)
			if id := threadID.Load(); id != 0 {
				procPostThreadMessageW.Call(uintptr(id), desktopWmQuit, 0, 0)
			}
			select {
			case <-done:
			case <-time.After(desktopStopWaitBudget):
			}
		})
	}
	return stop, nil
}
