//go:build windows

package engine

// Validates the native hit against the exact packaged subtree of a verified
// frame. Windows owns the relationship; window titles are never trust data.
import (
	"errors"

	"golang.org/x/sys/windows"
)

const coreWindowClass = "windows.ui.core.corewindow"

var (
	procIsChild       = user32.NewProc("IsChild")
	errHostedChanged  = errors.New("托管应用或窗口已变化，请重新观察")
	errPointerChanged = errors.New("鼠标落点窗口已变化或不属于授权窗口，请重新观察")
)

type hostedWindow struct {
	core    uintptr
	pid     uint32
	created windows.Filetime
}

func nativeChild(parent, child uintptr) bool {
	if parent == 0 || child == 0 {
		return false
	}
	ok, _, _ := procIsChild.Call(parent, child)
	return ok != 0
}

func (h hostedWindow) belongsTo(root uintptr) bool {
	return h.core != root && h.pid != 0 && windowPID(h.core) == h.pid &&
		nativeClass(h.core) == coreWindowClass && nativeChild(root, h.core)
}

func (h hostedWindow) sameProcess() bool {
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, h.pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(proc)
	var created, exit, kernel, user windows.Filetime
	var status uint32
	return windows.GetProcessTimes(proc, &created, &exit, &kernel, &user) == nil &&
		created == h.created && windows.GetExitCodeProcess(proc, &status) == nil && status == 259
}

type hostedEpoch struct {
	events     *windowEvents
	host, core uint64
}

func (e hostedEpoch) matches(host, core uintptr) bool {
	return e.events != nil && e.events.ready() && e.host == e.events.destroyed(host) && e.core == e.events.destroyed(core)
}

func (p *appPermit) bindHostedLifetime(events *windowEvents) error {
	if p.hosted.core == 0 {
		return nil
	}
	if !events.ready() {
		return errHostedChanged
	}
	p.hostedEpoch = hostedEpoch{events, events.destroyed(p.hwnd), events.destroyed(p.hosted.core)}
	return p.verify(p.hwnd)
}

func (a appTarget) matchesPointer(root, hit uintptr, pid uint32, inCore bool) bool {
	if root == 0 || hit == 0 || pid == 0 || root != a.hwnd {
		return false
	}
	if pid == a.pid && !inCore {
		return true // normal window or native frame decoration
	}
	return a.hosted.core != 0 && pid == a.hosted.pid && inCore
}

func (p *appPermit) checkPointerWindow(root, hit uintptr) error {
	if root == 0 || root != p.hwnd || hit == 0 {
		return errPointerChanged
	}
	core := p.hosted.core
	if core != 0 && (!p.hostedEpoch.matches(root, core) || p.verify(root) != nil) {
		return errHostedChanged
	}
	inCore := core != 0 && (core == hit || nativeChild(core, hit))
	if !p.matchesPointer(root, hit, windowPID(hit), inCore) {
		return errPointerChanged
	}
	return nil
}
