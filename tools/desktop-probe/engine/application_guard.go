//go:build windows

package engine

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"desktopprobe/apppolicy"
	"golang.org/x/sys/windows"
)

// The normal tool timeout never includes user think time. No input, focus,
// launch or activation occurs on a challenge. Only a matching retry can
// redeem it; the ticket stays in memory, never in tool text or transcripts.
type appTicket struct {
	target        appTarget
	owner, action string
	digest        [32]byte
	revision      uint64
	expires       time.Time
	foreground    bool
}
type appGate struct {
	window  func(string) (windowInfo, error)
	request *apppolicy.Request   // set by this call's private RPC metadata
	tickets map[string]appTicket // accessed only by the serial RPC dispatch loop
}
type appPermit struct {
	appTarget
	rules          apppolicy.Rules
	bindForeground bool
	hostedEpoch    hostedEpoch
}

// The dispatch loop is single-threaded; the UIA worker may check a lease.
var activeApp atomic.Pointer[appPermit]

func appBlocked(msg string) callResult {
	res := errResult(msg)
	res.code = "app_blocked"
	return res
}

func appDigest(name string, args map[string]any) [32]byte {
	b, _ := json.Marshal([]any{name, args})
	return sha256.Sum256(b)
}

func (g *appGate) issue(now time.Time, target appTarget, digest [32]byte, foreground bool) (string, error) {
	if g.tickets == nil {
		g.tickets = map[string]appTicket{}
	}
	for id, t := range g.tickets {
		if !now.Before(t.expires) {
			delete(g.tickets, id)
		}
	}
	if len(g.tickets) >= 32 {
		return "", errors.New("等待审批的桌面操作过多，已停止")
	}
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	id := hex.EncodeToString(b[:])
	req := g.request
	g.tickets[id] = appTicket{target, req.Owner, req.Action, digest, req.Rules.Revision, now.Add(3 * time.Minute), foreground}
	return id, nil
}

func (g *appGate) consume(now time.Time, digest [32]byte) (appTicket, error) {
	req := g.request
	t, ok := g.tickets[req.Token]
	delete(g.tickets, req.Token)
	if !ok || !now.Before(t.expires) || t.owner != req.Owner || t.action != req.Action || t.revision != req.Rules.Revision || digest != t.digest || req.Full {
		return appTicket{}, errChangedApp
	}
	return t, nil
}

func (g *appGate) appSelector(tool string, args map[string]any, fg uintptr) (appTarget, bool, error) {
	lookup := g.window
	if lookup == nil {
		lookup = toolWindow
	}
	name := strings.TrimSpace(strArg(args, "name"))
	mode := strings.ToLower(strings.TrimSpace(strArg(args, "mode")))
	var hwnd uintptr
	if tool == "App" && mode == "focus" {
		w, err := lookup(strArg(args, "window"))
		if err != nil {
			return appTarget{}, false, err
		}
		hwnd = w.HWND
	} else if tool == "App" {
		switch mode {
		case "switch", "ensure", "navigate", "launch", "resize":
		default:
			return appTarget{}, false, errUnknownApp
		}
		if mode == "navigate" && name == "" {
			if browserExes[adapterProcess(windowPID(fg))] {
				hwnd = fg
			} else {
				name = "chrome"
			}
		}
		if mode == "resize" && name == "" {
			hwnd = fg
		}
		if hwnd == 0 {
			if name == "" {
				return appTarget{}, false, errUnknownApp
			}
			if mode != "launch" {
				w, err := findAppWindow(name)
				if err != nil {
					return appTarget{}, false, err
				}
				hwnd = w.HWND
			}
			if hwnd == 0 && (mode == "ensure" || mode == "launch" || mode == "navigate") {
				t, err := launchTarget(name)
				return t, false, err
			}
		}
	} else {
		hwnd = fg
		if pattern := strings.TrimSpace(strArg(args, "window")); pattern != "" && (tool == "Click" || tool == "Type" || tool == "Find" || tool == "Batch" || tool == "Act") {
			w, err := lookup(pattern)
			if err != nil {
				return appTarget{}, false, err
			}
			if (tool != "Click" || strings.HasPrefix(pattern, windowIDPrefix)) && w.HWND != fg {
				return appTarget{}, false, errChangedApp
			}
			hwnd = w.HWND
		}
	}
	a, err := windowApp(hwnd)
	if err == nil && tool == "App" && chromeAlias(name) {
		// An already open window found by basename is only a candidate.
		verified, e := installedChrome()
		if e != nil || !strings.EqualFold(verified.id, a.id) || verified.stamp != a.stamp {
			return appTarget{}, false, errChromeInstall
		}
	}
	return a, hwnd == fg, err
}

// Some system utilities have both a classic launcher and a package. A
// block on either identity wins; never extend an allow rule to a basename.
func (a appTarget) deniedByAlias(r apppolicy.Rules) bool {
	if len(r.Block) == 0 {
		return false
	}
	var file os.FileInfo
	if a.image != "" {
		file, _ = os.Stat(a.image)
	}
	for _, blocked := range r.Block {
		if strings.EqualFold(a.image, blocked) {
			return true
		}
		if file != nil && filepath.IsAbs(blocked) {
			if other, err := localImage(blocked); err == nil && other.stamp == a.stamp {
				return true
			}
		}
	}
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		return true
	}
	for name, pkg := range map[string]string{
		"notepad.exe": "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
		"calc.exe":    "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
		"mspaint.exe": "Microsoft.Paint_8wekyb3d8bbwe!App",
	} {
		exe := filepath.Join(dir, name)
		if (strings.EqualFold(a.id, pkg) || strings.EqualFold(a.id, exe)) && r.Verdict(pkg, true, exe) == apppolicy.Reject {
			return true
		}
	}
	return false
}

func (a appTarget) canRemember() bool {
	if !apppolicy.ValidID(a.id) {
		return false
	}
	switch strings.ToLower(filepath.Base(a.id)) {
	case "applicationframehost.exe", "rundll32.exe", "cmd.exe", "pwsh.exe", "powershell.exe", "wscript.exe", "cscript.exe", "mshta.exe", "conhost.exe", "explorer.exe", "windowsterminal.exe":
		return false
	}
	return !strings.HasPrefix(strings.ToLower(a.id), "microsoft.windowsterminal_")
}

// Approval is not an exemption from user-takeover protection. A composer
// decision is received before this sample. Windows cannot attribute subsequent
// input ticks to that click, so any later input stops the request, even while
// the target is being resolved. Never slide the baseline until input stops.
type approvalInput struct {
	stamp      uint32
	foreground uintptr
	since      time.Time
}

func (entry approvalInput) check(stamp uint32, foreground uintptr) error {
	if entry.foreground == 0 || entry.foreground != foreground || entry.stamp != stamp {
		return errTakenOver
	}
	return nil
}

func (entry approvalInput) idle() error {
	if wait := 100*time.Millisecond - time.Since(entry.since); wait > 0 {
		time.Sleep(wait)
	}
	if workerStopping.Load() {
		return errors.New("已请求停止")
	}
	stamp, err := inputStamp()
	if err != nil {
		return err
	}
	return entry.check(stamp, foregroundWindow())
}

func (g *appGate) authorize(name string, args map[string]any) (*appPermit, *callResult) {
	return g.authorizeAt(name, args, foregroundWindow())
}

func (g *appGate) authorizeAt(name string, args map[string]any, fg uintptr) (*appPermit, *callResult) {
	reject := func(err error) (*appPermit, *callResult) { res := appBlocked(err.Error()); return nil, &res }
	req := g.request
	if req == nil || req.Owner == "" || req.Rules.Check() != nil {
		return reject(errUnknownApp)
	}
	if name == "Shortcut" {
		if err := appShortcut(strArg(args, "shortcut")); err != nil {
			return reject(err)
		}
	}
	now := time.Now()
	digest := appDigest(name, args)
	var old appTicket
	var err error
	retry := req.Token != ""
	if retry {
		old, err = g.consume(now, digest)
		if err != nil {
			return reject(err)
		}
		// Clicking the composer can bring *our* parent window to the front.
		// Restore only that exact previous HWND, never an unrelated foreground.
		if old.foreground && fg != old.target.hwnd {
			if fg == 0 || windowPID(fg) != uint32(os.Getppid()) {
				return reject(errChangedApp)
			}
			fg = old.target.hwnd
		}
	}
	target, front, err := g.appSelector(name, args, fg)
	if errors.Is(err, errWindowRef) {
		res := errResult(err.Error())
		res.code = "window_missing"
		return nil, &res
	}
	if err != nil {
		return reject(err)
	}
	if retry && (target != old.target || front != old.foreground) {
		return reject(errChangedApp)
	}
	verdict := req.Rules.Verdict(target.id, req.Full, target.image)
	if verdict == apppolicy.Reject || target.deniedByAlias(req.Rules) {
		return reject(errors.New("应用在黑名单内，已拒绝本次桌面操作"))
	}
	if verdict == apppolicy.Confirm && !retry {
		if req.Action == "" {
			return reject(errors.New("此应用需要在主会话中确认，未执行"))
		}
		token, err := g.issue(now, target, digest, front)
		if err != nil {
			return reject(err)
		}
		res := appBlocked("应用待审批，尚未执行")
		res.DesktopReview = &apppolicy.Review{Token: token, Name: target.name, ID: target.id, Icon: appIcon(target), CanAdd: target.canRemember()}
		return nil, &res
	}
	return &appPermit{appTarget: target, rules: req.Rules, bindForeground: front}, nil
}

func (p *appPermit) verify(hwnd uintptr) error {
	if p == nil || hwnd == 0 {
		return errChangedApp
	}
	a, err := windowApp(hwnd)
	if err != nil || !strings.EqualFold(p.id, a.id) || (p.hwnd != 0 && p.appTarget != a) || a.deniedByAlias(p.rules) {
		return errChangedApp
	}
	if p.hostedEpoch.events != nil && !p.hostedEpoch.matches(hwnd, p.hosted.core) {
		return errHostedChanged
	}
	// A newly opened window may belong to a different process. Bind it only
	// after matching the actual executable/package, before the first input.
	if p.hwnd == 0 {
		if p.stamp != "" && a.stamp != p.stamp {
			return errChangedApp
		}
		p.appTarget = a
	}
	return nil
}

func checkAppWindow(hwnd uintptr) error {
	if !workerActive.Load() {
		return nil
	}
	return activeApp.Load().verify(hwnd)
}

func (p *appPermit) recheckInput(hwnd uintptr) error {
	if p == nil || p.hwnd == 0 || p.hwnd != hwnd || p.pid != windowPID(hwnd) {
		return errChangedApp
	}
	var created, exit, k, u windows.Filetime
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, p.pid)
	if err != nil {
		return errChangedApp
	}
	defer windows.CloseHandle(h)
	if windows.GetProcessTimes(h, &created, &exit, &k, &u) != nil || created != p.created {
		return errChangedApp
	}
	if p.hosted.core != 0 && (!p.hostedEpoch.matches(hwnd, p.hosted.core) || !p.hosted.belongsTo(hwnd) || !p.hosted.sameProcess()) {
		return errHostedChanged
	}
	return nil
}

func appShortcut(raw string) error {
	mods, key, err := parseShortcut(raw)
	if err != nil {
		return err
	}
	alt, ctrl, win := false, false, key == 0x5b || key == 0x5c
	for _, m := range mods {
		alt = alt || m == vkMenu
		ctrl = ctrl || m == vkControl
		win = win || m == 0x5b || m == 0x5c
	}
	if win || alt && (key == 9 || key == 27) || ctrl && key == 27 || ctrl && alt && key == 0x2e || key >= 0xb4 && key <= 0xb7 {
		return errors.New("无法确认此快捷键切换后的应用。请通过 App 指定唯一目标")
	}
	return nil
}

func gatedLaunch(name string, closeWithWorker bool) (string, error) {
	p := activeApp.Load()
	if p == nil || p.hwnd != 0 {
		return "", errChangedApp
	}
	a, err := launchTarget(name)
	if err != nil || p.appTarget != a || a.deniedByAlias(p.rules) {
		return "", errChangedApp
	}
	if err = checkLease(); err != nil {
		return "", err
	}
	if err = sealed(); err != nil {
		return "", err
	}
	if a.image != "" {
		// Launch the resolved executable directly: never dispatch a mutable link.
		cmd := exec.Command(a.image)
		cmd.Dir = filepath.Dir(a.image)
		cmd.SysProcAttr = launchAttr(closeWithWorker)
		if err = cmd.Start(); err != nil {
			return "", fmt.Errorf("应用启动失败：%w", err)
		}
		_ = cmd.Process.Release()
	} else {
		target := `shell:AppsFolder\` + a.id
		if closeWithWorker {
			_, err = shellExecute("open", target, "", "", 1)
		} else {
			err = launchDetached(target)
		}
		if err != nil {
			return "", err
		}
	}
	markSent()
	if waitWindowTitle(a.name, 5*time.Second) {
		return a.name + " launched.", nil
	}
	return "Launching " + a.name + " sent, but window not detected yet.", nil
}
