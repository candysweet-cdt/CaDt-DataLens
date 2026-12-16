//go:build windows

package engine

// wait_events.go：供 WaitFor 和短时只读查找监听前台或目标进程的可访问性变化。
// 回调合并通知，条件仍在调用线程重新验证，未收到通知时按间隔轮询。

import (
	"runtime"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	setEventHook     = user32.NewProc("SetWinEventHook")
	removeEventHook  = user32.NewProc("UnhookWinEvent")
	waitEventMessage = user32.NewProc("MsgWaitForMultipleObjectsEx")
	peekEventMessage = user32.NewProc("PeekMessageW")

	waitSignals  sync.Map
	waitCallback = windows.NewCallback(func(h, event, hwnd, object, child, thread, stamp uintptr) uintptr {
		if v, ok := waitSignals.Load(h); ok {
			v.(watchSink).notify(event, hwnd, int32(object), child)
		}
		return 0
	})
)

// 仅短时只读缓存合并已知变化源；WaitFor 和不确定事件照旧唤醒全量检查。
type watchSink struct {
	changes chan struct{}
	dirty   *changeBatch
	event   func(uintptr, uintptr, int32, uintptr)
	failed  func()
}

func (s watchSink) notify(event, hwnd uintptr, object int32, child uintptr) {
	// WinUser.h 的 event 是 DWORD，idChild 是 LONG。x64 参数槽的高 32 位可能有残值。
	event = uintptr(uint32(event))
	child = uintptr(uint32(child))
	if s.event != nil {
		s.event(event, hwnd, object, child)
	}
	if s.dirty != nil && hwnd != 0 && child == 0 && (object == 0 || object == -4) && s.dirty.record(hwnd, event) {
		return
	}
	select {
	case s.changes <- struct{}{}:
	default:
	}
}

type eventMessage struct {
	hwnd    uintptr
	msg     uint32
	w, l    uintptr
	stamp   uint32
	pos     point
	private uint32
}

func watchWait(condition, window string) (<-chan struct{}, func()) {
	var pid uint32
	lo, hi := uintptr(3), uintptr(3) // EVENT_SYSTEM_FOREGROUND
	if window != "" && condition != "active_window" {
		w, err := resolveWindow(window)
		if err == nil {
			pid = w.PID
		}
	}
	if condition != "active_window" {
		if pid == 0 {
			return nil, func() {}
		}
		lo, hi = 0x8000, 0x800e // CREATE .. VALUECHANGE
	} else {
		pid = 0
	} // 前台切换也包括其他进程，始终按 EVENT_SYSTEM_FOREGROUND 唤醒。
	return watchEvents(lo, hi, pid, nil)
}

func watchEvents(lo, hi uintptr, pid uint32, dirty *changeBatch) (<-chan struct{}, func()) {
	return watchWithSink(lo, hi, pid, watchSink{dirty: dirty})
}

func watchWithSink(lo, hi uintptr, pid uint32, sink watchSink) (<-chan struct{}, func()) {
	quit, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return nil, func() {}
	}
	ready := make(chan bool, 1)
	changes := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)
		var msg eventMessage
		peekEventMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 0)
		h, _, _ := setEventHook.Call(lo, hi, 0, waitCallback, uintptr(pid), 0, 2)
		if h == 0 {
			ready <- false
			return
		}
		defer removeEventHook.Call(h)
		sink.changes = changes
		waitSignals.Store(h, sink)
		defer waitSignals.Delete(h)
		ready <- true
		for {
			// 可等待的退出事件避免消息队列满时 PostThreadMessage 失败导致卡死。
			result, _, _ := waitEventMessage.Call(1, uintptr(unsafe.Pointer(&quit)), 0xffffffff, 0x04ff, 4)
			if result != 1 {
				if sink.failed != nil {
					sink.failed()
				}
				// 监听中断也视为一次变化，禁止复用未受监控的树。
				select {
				case changes <- struct{}{}:
				default:
				}
				return
			}
			for i := 0; i < 64; i++ {
				ok, _, _ := peekEventMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1)
				if ok == 0 {
					break
				}
			}
		}
	}()
	if !<-ready {
		windows.CloseHandle(quit)
		return nil, func() {}
	}
	return changes, func() {
		windows.SetEvent(quit)
		<-done
		windows.CloseHandle(quit)
	}
}

func waitDelay(interval, elapsed, remaining time.Duration) time.Duration {
	// 昂贵的查找适当退避，不睡过截止时间。
	return min(remaining, max(interval, min(elapsed/2, 500*time.Millisecond)))
}
