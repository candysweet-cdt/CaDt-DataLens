//go:build windows

package engine

import (
	"encoding/json"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"
	"unsafe"

	"desktopprobe/apppolicy"
	"golang.org/x/sys/windows"
)

// A hidden STATIC window owned by the test binary. Never use real user
// windows, synthesize input or register a global hotkey in these tests.
func fixtureAppWindow(t *testing.T) uintptr {
	t.Helper()
	runtime.LockOSThread()
	t.Cleanup(runtime.UnlockOSThread)
	class, _ := windows.UTF16PtrFromString("STATIC")
	title, _ := windows.UTF16PtrFromString("记事本") // title must not confer trust
	h, _, err := user32.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)), 0, 0, 0, 8, 8, 0, 0, 0, 0)
	if h == 0 {
		t.Fatal(err)
	}
	t.Cleanup(func() { user32.NewProc("DestroyWindow").Call(h) })
	return h
}

func TestDesktopAppPolicyWorkerFlow(t *testing.T) {
	h := fixtureAppWindow(t)
	other := fixtureAppWindow(t)
	target, err := windowApp(h)
	if err != nil || target.pid != uint32(os.Getpid()) || target.name == "记事本" {
		t.Fatal(target, err)
	}
	r := apppolicy.Rules{Block: []string{}, Allow: []string{}}
	req := &apppolicy.Request{Owner: "test", Action: "op", Rules: r}
	g := appGate{request: req}
	for _, name := range []string{"Act", "Batch", "Click", "Move", "Type", "Scroll", "Find", "Shortcut", "MultiEdit", "MultiSelect"} {
		t.Run(name, func(t *testing.T) {
			args := map[string]any{"shortcut": "ctrl+a", "text": "private-fixture"}
			req.Token = ""
			grant, challenge := g.authorizeAt(name, args, h)
			if grant != nil || challenge == nil || challenge.DesktopReview == nil || !challenge.IsError {
				t.Fatal("must request review")
			}
			review := challenge.DesktopReview
			b, _ := json.Marshal(challenge.Content)
			if strings.Contains(string(b), review.Token) || strings.Contains(string(b), "private-fixture") || review.ID != target.id || review.Name != target.name || !review.CanAdd {
				t.Fatal("unsafe review")
			}
			if review.Icon != "" && !strings.HasPrefix(review.Icon, "data:image/png;base64,") {
				t.Fatal("unexpected icon type")
			}
			req.Token = review.Token
			permit, deny := g.authorizeAt(name, args, h)
			if deny != nil || permit == nil || permit.verify(h) != nil || permit.verify(other) == nil || permit.recheckInput(other) == nil {
				t.Fatal("window binding")
			}
			if _, bad := g.authorizeAt(name, args, h); bad == nil || bad.DesktopReview != nil {
				t.Fatal("ticket replay")
			}
		})
	}
	req.Token = ""
	req.Full = true
	if p, _ := g.authorizeAt("Click", nil, h); p == nil {
		t.Fatal("full")
	}
	req.Full = false
	req.Rules.Allow = []string{strings.ToUpper(target.id)}
	if p, _ := g.authorizeAt("Click", nil, h); p == nil {
		t.Fatal("allow")
	}
	req.Rules.Block = []string{target.id}
	for _, full := range []bool{false, true} {
		req.Full = full
		p, err := g.authorizeAt("Click", nil, h)
		if p != nil || err == nil || err.DesktopReview != nil || err.code != "app_blocked" {
			t.Fatal("deny", full)
		}
		if p, _ := g.authorizeAt("Click", nil, 0); p != nil {
			t.Fatal("unresolved")
		}
	}
}

func TestDesktopAppApprovalInputSnapshot(t *testing.T) {
	hwnd, other := fixtureAppWindow(t), fixtureAppWindow(t)
	// The approved click precedes the worker RPC; it is not an exception for
	// a subsequent keyboard/mouse tick or different foreground window.
	entry := approvalInput{stamp: 33, foreground: hwnd}
	if entry.check(33, hwnd) != nil {
		t.Fatal("idle current target")
	}
	if entry.check(34, hwnd) != errTakenOver || entry.check(33, other) != errTakenOver || entry.check(34, other) != errTakenOver {
		t.Fatal("new input/focus must stop")
	}
	if entry.check(34, hwnd) != errTakenOver {
		t.Fatal("repeated checks must not refresh the stamp")
	}
	if (approvalInput{}).check(0, 0) == nil {
		t.Fatal("missing foreground")
	}
}

func TestDesktopAppTicketIsolation(t *testing.T) {
	h := fixtureAppWindow(t)
	other := fixtureAppWindow(t)
	for _, what := range []string{"args", "tool", "owner", "action", "scope", "revision", "target", "pid", "expired", "changedFile"} {
		t.Run(what, func(t *testing.T) {
			req := &apppolicy.Request{Owner: "one", Action: "t1", Rules: apppolicy.Rules{Allow: []string{}, Block: []string{}}}
			g := appGate{request: req}
			args := map[string]any{"text": "one"}
			_, res := g.authorizeAt("Type", args, h)
			if res == nil || res.DesktopReview == nil {
				t.Fatal("missing ticket")
			}
			req.Token = res.DesktopReview.Token
			old := g.tickets[req.Token]
			name, hwnd := "Type", h
			switch what {
			case "args":
				args["text"] = "two"
			case "tool":
				name = "Click"
			case "owner":
				req.Owner = "two"
			case "action":
				req.Action = "t2"
			case "scope":
				req.Full = true
			case "revision":
				req.Rules.Revision++
			case "target":
				hwnd = other
			case "pid":
				old.target.pid++
			case "expired":
				old.expires = time.Now().Add(-time.Minute)
			case "changedFile":
				old.target.stamp = "other"
			}
			g.tickets[req.Token] = old
			p, rejected := g.authorizeAt(name, args, hwnd)
			if p != nil || rejected == nil || rejected.DesktopReview != nil || len(g.tickets) != 0 {
				t.Fatal("stale approval")
			}
		})
	}
}

func TestDesktopRegisteredTargetAndAlias(t *testing.T) {
	apps := []packagedApp{{Name: "记事本", ID: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"}}
	empty := func() []string { return nil }
	for _, name := range []string{"Notepad.exe", "记事本", "notepad", apps[0].ID} {
		a, err := registeredTarget(name, apps, empty)
		if err != nil || a.id != apps[0].ID {
			t.Fatal(name, err)
		}
		rules := apppolicy.Defaults()
		if rules.Verdict(a.id, false) != apppolicy.Accept {
			t.Fatal("default whitelist")
		}
		rules.Block = []string{a.id}
		if rules.Verdict(a.id, true) != apppolicy.Reject {
			t.Fatal("alias bypass")
		}
	}
	impostor := []packagedApp{{Name: apps[0].Name, ID: "OtherVendor_abcdefgh12345!App"}}
	a, err := registeredTarget("notepad", impostor, empty)
	if err != nil || apppolicy.Defaults().Verdict(a.id, false) != apppolicy.Confirm {
		t.Fatal("display name trusted")
	}
	if _, err := registeredTarget("notepad", append(apps, impostor...), empty); err == nil {
		t.Fatal("ambiguous package")
	}
	if _, err := registeredTarget("demo", nil, func() []string { return []string{`C:\Mock\demo.lnk`, `D:\Mock\demo.lnk`} }); err == nil {
		t.Fatal("ambiguous link")
	}
	if _, err := registeredTarget("de", nil, func() []string { return []string{`C:\Mock\demo.lnk`} }); err == nil {
		t.Fatal("partial link")
	}
	h := fixtureAppWindow(t)
	req := &apppolicy.Request{Owner: "user", Action: "resize", Rules: apppolicy.Rules{Block: []string{}, Allow: []string{}}}
	gate := appGate{request: req}
	_, res := gate.authorizeAt("App", map[string]any{"mode": "resize"}, h)
	if res == nil || res.DesktopReview == nil {
		t.Fatal("missing resize challenge")
	}
	req.Token = res.DesktopReview.Token
	if _, bad := gate.authorizeAt("App", map[string]any{"mode": "switch"}, h); bad == nil || bad.DesktopReview != nil {
		t.Fatal("cross-mode replay")
	}
}

func TestDesktopAppSwitchKeys(t *testing.T) {
	for _, chord := range []string{"alt+tab", "ALT+Shift+TAB", "option+esc", "win+r", "ctrl+escape", "ctrl+shift+esc", "meta"} {
		if appShortcut(chord) == nil {
			t.Fatal(chord)
		}
	}
	for _, chord := range []string{"ctrl+a", "ctrl+tab", "tab", "enter", "ctrl+l"} {
		if err := appShortcut(chord); err != nil {
			t.Fatal(chord, err)
		}
	}
	if (appTarget{id: `C:\Mock\cmd.exe`}).canRemember() {
		t.Fatal("generic launcher")
	}
	if !workerMutation("Batch", nil) || !workerMutation("App", map[string]any{"mode": "navigate"}) || workerMutation("App", map[string]any{"mode": "packages"}) || workerMutation("Find", map[string]any{"action": "list"}) {
		t.Fatal("mutation boundary")
	}
}
