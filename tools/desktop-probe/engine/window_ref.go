//go:build windows

package engine

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const windowIDPrefix = "win@"

type windowIdentity struct {
	hwnd, owner uintptr
	pid, thread uint32
	created     windows.Filetime
	class       string
}

type windowEntry struct {
	identity  windowIdentity
	owner     string
	destroyed uint64
	seen      time.Time
}

type windowBook struct {
	entries map[string]windowEntry
}

func identifyWindow(w windowInfo) (windowIdentity, bool) {
	var pid uint32
	thread, _, _ := procGetWindowThreadProcID.Call(w.HWND, uintptr(unsafe.Pointer(&pid)))
	if thread == 0 || pid == 0 || pid != w.PID {
		return windowIdentity{}, false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return windowIdentity{}, false
	}
	defer windows.CloseHandle(h)
	var created, exit, kernel, user windows.Filetime
	if windows.GetProcessTimes(h, &created, &exit, &kernel, &user) != nil || created == (windows.Filetime{}) {
		return windowIdentity{}, false
	}
	owner, _, _ := procGetWindow.Call(w.HWND, gwOwner)
	class := nativeClass(w.HWND)
	if class == "" || windowPID(w.HWND) != pid {
		return windowIdentity{}, false
	}
	return windowIdentity{w.HWND, owner, pid, uint32(thread), created, class}, true
}

func (b *windowBook) issue(id windowIdentity, owner string, destroyed uint64, now time.Time) string {
	if b.entries == nil {
		b.entries = make(map[string]windowEntry)
	}
	for key, entry := range b.entries {
		if now.Sub(entry.seen) > 15*time.Minute || (entry.identity.hwnd == id.hwnd && (entry.identity != id || entry.destroyed != destroyed)) {
			delete(b.entries, key)
			continue
		}
		if entry.identity == id && entry.owner == owner {
			entry.seen = now
			b.entries[key] = entry
			return key
		}
	}
	if len(b.entries) >= 256 {
		return ""
	}
	var nonce [12]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return ""
	}
	key := windowIDPrefix + hex.EncodeToString(nonce[:])
	b.entries[key] = windowEntry{id, owner, destroyed, now}
	return key
}

var errWindowRef = errors.New("窗口引用已失效；请用 ListWindows 重新观察当前窗口，不要按旧标题猜测")

func (s *probeServer) ownerKey() string {
	if s.apps.request != nil {
		return s.apps.request.Owner
	}
	return ""
}

func (s *probeServer) windowID(w windowInfo) string {
	if workerActive.Load() && s.ownerKey() == "" {
		return ""
	}
	if !s.changes.ready() {
		return ""
	}
	id, ok := identifyWindow(w)
	if !ok {
		return ""
	}
	return s.windows.issue(id, s.ownerKey(), s.changes.destroyed(w.HWND), time.Now())
}

func (s *probeServer) toolWindow(selector string) (windowInfo, error) {
	selector = strings.TrimSpace(selector)
	if !strings.HasPrefix(selector, windowIDPrefix) {
		return toolWindow(selector)
	}
	now := time.Now()
	entry, ok := s.windows.entries[selector]
	if !ok || entry.owner != s.ownerKey() || now.Sub(entry.seen) > 15*time.Minute || !s.changes.ready() ||
		s.changes.destroyed(entry.identity.hwnd) != entry.destroyed {
		return windowInfo{}, errWindowRef
	}
	w, err := inspectWindow(entry.identity.hwnd)
	if err != nil || minimizedWindow(w) {
		return windowInfo{}, errWindowRef
	}
	visible, _, _ := procIsWindowVisible.Call(w.HWND)
	id, valid := identifyWindow(w)
	if visible == 0 || !valid || id != entry.identity || s.changes.destroyed(w.HWND) != entry.destroyed {
		return windowInfo{}, errWindowRef
	}
	entry.seen = now
	s.windows.entries[selector] = entry
	return w, nil
}

// Exact owner chain, not just same PID: unrelated top-level windows are never
// treated as a dialog of the requested window.
func ownedBy(child, target uintptr) bool {
	if child == 0 || target == 0 || windowPID(child) == 0 || windowPID(child) != windowPID(target) {
		return false
	}
	for i := 0; i < 16 && child != 0; i++ {
		if child == target {
			return true
		}
		child, _, _ = procGetWindow.Call(child, gwOwner)
	}
	return false
}

// No mouse, keyboard, shortcut, synthetic input or tab selection. The worker's
// ordinary App policy and input lease are already established in guardedCall.
func (s *probeServer) focusWindow(args map[string]any) callResult {
	token := strArg(args, "window")
	if !strings.HasPrefix(token, windowIDPrefix) || strArg(args, "name") != "" {
		return paramError("App(mode=focus) 仅使用 ListWindows 返回的 window=win@...，不要传应用名")
	}
	for k := range args {
		if k != "mode" && k != "window" && k != "reason" {
			return paramError("App(mode=focus) 不接受参数 " + k)
		}
	}
	s.labels.refs = nil
	s.refs.refs = nil
	s.shots.items = nil
	w, err := s.toolWindow(token)
	if err != nil {
		return errResult(err.Error())
	}
	if err = checkAppWindow(w.HWND); err != nil {
		return appBlocked(err.Error())
	}
	if err = checkLease(); err != nil {
		return errResult(err.Error())
	}
	stamp, err := inputStamp()
	if err != nil {
		return errResult(err.Error())
	}
	if !ownedBy(foregroundWindow(), w.HWND) {
		markSent()
		procSetForegroundWindow.Call(w.HWND)
		for deadline := time.Now().Add(300 * time.Millisecond); !ownedBy(foregroundWindow(), w.HWND) && time.Now().Before(deadline); {
			if workerStopping.Load() {
				return errResult("已请求停止")
			}
			time.Sleep(15 * time.Millisecond)
		}
	}
	current, err := inputStamp()
	if err != nil || current != stamp {
		return errResult(errTakenOver.Error())
	}
	if _, err := s.toolWindow(token); err != nil {
		return errResult(err.Error())
	}
	fg := foregroundWindow()
	if !ownedBy(fg, w.HWND) {
		return errResult("无法确认前台窗口；请手动切换后再观察，不要点击窗口来切换")
	}
	actual, err := inspectWindow(fg)
	if err != nil {
		return errResult(err.Error())
	}
	// A focused owned modal still needs observation and independent action
	// authorization. Never widen this call's permit to cover its input.
	out := textResult(fmt.Sprintf("foreground=%q window=%s next=Observe or Snapshot(use_vision=true,scope=auto)", truncate(actual.Title, 56), s.windowID(actual)))
	out.verified = true
	return out
}
