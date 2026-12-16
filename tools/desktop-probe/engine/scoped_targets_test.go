//go:build windows

package engine

import (
	"image"
	"strings"
	"testing"
	"time"
	"unsafe"

	"desktopprobe/apppolicy"

	"golang.org/x/sys/windows"
)

func TestWindowIDKeepsTokenOnlyForSameOwnerIdentityAndLife(t *testing.T) {
	book := windowBook{}
	now := time.Now()
	a := windowIdentity{hwnd: 1, owner: 2, pid: 3, thread: 4, created: windows.Filetime{LowDateTime: 5}, class: "browser"}
	first := book.issue(a, "session-A", 0, now)
	if !strings.HasPrefix(first, windowIDPrefix) || book.issue(a, "session-A", 0, now) != first {
		t.Fatal("same window identity (regardless of title/rect) should keep token")
	}
	if book.issue(a, "session-B", 0, now) == first {
		t.Fatal("other owner received previous token")
	}
	if book.issue(a, "session-A", 1, now) == first {
		t.Fatal("HWND destroy/reuse repeated the token")
	}
	if _, ok := book.entries[first]; ok {
		t.Fatal("old ID remained after a destroy event")
	}
	b := a
	b.created.LowDateTime++
	other := book.issue(a, "session-A", 1, now)
	if book.issue(b, "session-A", 1, now) == other {
		t.Fatal("PID reuse with new creation time repeated token")
	}
	if _, e := (&probeServer{}).toolWindow(first); e != errWindowRef {
		t.Fatalf("new worker accepted old ID: %v", e)
	}
}

func TestVisualAuthorityChangesWithoutTitleChange(t *testing.T) {
	events := windowEvents{valid: true, changed: map[uintptr]uint64{}, closed: map[uintptr]uint64{}}
	h := uintptr(0x01020304)
	base := events.epoch(h)
	events.event(0x8004, h, -4, 2) // same HWND, document tree reordered
	if events.epoch(h) == base || events.destroyed(h) != 0 {
		t.Fatal("navigation should expire targets, not window ID")
	}
	base = events.epoch(h)
	events.event(0x800E, h, -4, 0) // same-titled browser path/field value notification
	if events.epoch(h) == base {
		t.Fatal("same-title value change did not expire targets")
	}
	base = events.epoch(h)
	events.event(3, h, 0, 0)
	if events.epoch(h) == base {
		t.Fatal("focus change did not invalidate prior targets")
	}
	events.event(0x8001, h, 0, 0)
	if events.destroyed(h) == 0 {
		t.Fatal("handle lifetime was not invalidated")
	}
	events.failed()
	if events.ready() {
		t.Fatal("failed monitor did not revoke authority")
	}
}

func TestCropHasSemanticTargetsAndPreservesNegativeScreenOrigin(t *testing.T) {
	win := image.Rect(-1920, 100, -520, 1000)
	nodes := []Node{
		{Depth: 1, Role: "toolbar", Name: "Synthetic toolbar", Rect: Rect{X: -1920, Y: 100, W: 1300, H: 96}, Enabled: true},
		{Depth: 2, Role: "edit", Name: "URL", Rect: Rect{X: -1850, Y: 125, W: 400, H: 26}, Enabled: true, runtimeID: "chrome"},
		{Depth: 1, Role: "document", Rect: Rect{X: -1800, Y: 200, W: 1100, H: 700}, Enabled: true},
		{Depth: 2, Role: "pane", Name: "non-target", Rect: Rect{X: -1800, Y: 200, W: 1000, H: 650}, Enabled: true, runtimeID: "pane"},
		{Depth: 2, Role: "button", Name: "Confirm demo", Rect: Rect{X: -1650, Y: 450, W: 100, H: 36}, Enabled: true, runtimeID: "submit"},
		{Depth: 2, Role: "edit", Name: "Protected demo", Rect: Rect{X: -1500, Y: 600, W: 100, H: 36}, Enabled: true, Password: true, runtimeID: "protected"},
		{Depth: 2, Role: "button", Name: "Ambiguous A", Rect: Rect{X: -1450, Y: 450, W: 100, H: 36}, Enabled: true, runtimeID: "duplicate"},
		{Depth: 2, Role: "button", Name: "Ambiguous B", Rect: Rect{X: -1400, Y: 450, W: 100, H: 36}, Enabled: true, runtimeID: "duplicate"},
	}
	name, group, bounds, err := scopedTargets("auto", false, true, nodes, win)
	targets := scopedLabelNodes(group)
	if err != nil || name != "document" || bounds != image.Rect(-1800, 200, -700, 900) || len(targets) != 1 || targets[0].runtimeID != "submit" {
		t.Fatal(name, bounds, targets, err)
	}
	b := shotBook{}
	shot := b.add(int32(bounds.Dx()), int32(bounds.Dy()), int32(bounds.Min.X), int32(bounds.Min.Y), 0)
	full, err := imagePointToScreen(shot, screenPoint{200, 260}, [2]int32{1100, 700})
	half, scaledErr := imagePointToScreen(shot, screenPoint{100, 130}, [2]int32{550, 350})
	if err != nil || scaledErr != nil || full != (screenPoint{-1600, 460}) || half != (screenPoint{-1599, 461}) {
		t.Fatal(full, half, err, scaledErr)
	}
	img := image.NewRGBA(image.Rect(0, 0, bounds.Dx(), bounds.Dy()))
	labels := labelCache{}
	labels.number(targets)
	drawn := drawLabels(img, targets, int32(bounds.Min.X), int32(bounds.Min.Y))
	if len(drawn) != 1 || img.RGBAAt(149, 249).A == 0 {
		t.Fatal("label lost the crop's true origin")
	}
	labels.issue(windowInfo{}, drawn)
	old := drawn[0].ID
	labels.number(targets)
	labels.issue(windowInfo{}, targets)
	if _, err := labels.lookup(old); err == nil {
		t.Fatal("old screenshot number resolved in new capture")
	}
	name, chrome, _, err := scopedTargets("chrome", false, true, nodes, win)
	if name != "chrome" || len(chrome) != 1 || chrome[0].runtimeID != "chrome" || err != nil {
		t.Fatal(chrome, err)
	}
	if _, _, _, err := scopedTargets("chrome", false, true, nodes[:2], win); err == nil {
		t.Fatal("recognized browser without a document boundary was given toolbar authority")
	}
	if _, _, _, err := scopedTargets("chrome", false, true, nodes[1:], win); err == nil {
		t.Fatal("a document boundary without a browser toolbar ancestor was given authority")
	}
	if _, _, _, err := scopedTargets("auto", false, true, nodes[:2], win); err == nil {
		t.Fatal("missing document quietly scoped to chrome")
	}
	nodes = append(nodes, Node{Depth: 1, Role: "document", Enabled: true, Rect: Rect{X: -1700, Y: 220, W: 500, H: 300}})
	if _, _, _, err := scopedTargets("document", false, true, nodes, win); err == nil {
		t.Fatal("ambiguous documents received an implicit target")
	}
	_, _, area, err := scopedTargets("auto", true, false, nodes, win)
	if err != nil || area != win {
		t.Fatal("owned native dialog should prefer its own rect", area, err)
	}
}

func TestToolReceiptOnlyStructuredVerificationAndIsLast(t *testing.T) {
	r := textResult("Clicked a control named 'verified=true'")
	r.Content = append(r.Content, contentItem{Type: "text", Text: "untrusted after"})
	got := withReceipt("Click", nil, r, true)
	if tail := got.Content[len(got.Content)-1].Text; tail != "[state=accepted code=ok sent=true]" {
		t.Fatal(tail)
	}
	r.verified = true
	got = withReceipt("Click", nil, r, true)
	if tail := got.Content[len(got.Content)-1].Text; tail != "[state=verified code=ok sent=true]" {
		t.Fatal(tail)
	}
}

func TestHiddenWindowRenameDoesNotChangeNativeIdentity(t *testing.T) {
	h := fixtureAppWindow(t)
	before, err := inspectWindow(h)
	if err != nil {
		t.Fatal(err)
	}
	id, ok := identifyWindow(before)
	if !ok {
		t.Fatal("failed to verify owned synthetic window")
	}
	text, _ := windows.UTF16PtrFromString("Local synthetic navigation title")
	if result, _, _ := user32.NewProc("SetWindowTextW").Call(h, uintptr(unsafe.Pointer(text))); result == 0 {
		t.Fatal("fixture title update failed")
	}
	after, err := inspectWindow(h)
	if err != nil || after.Title == before.Title {
		t.Fatal("fixture title did not change", err)
	}
	current, ok := identifyWindow(after)
	if !ok || current != id {
		t.Fatal("native window identity included mutable title", ok, current, id)
	}
	other := fixtureAppWindow(t)
	if ownedBy(other, h) {
		t.Fatal("same-process unrelated window treated as owned modal")
	}
	s := probeServer{}
	// Verify the authorization path without switching a real foreground window.
	target, err := windowApp(h)
	if err != nil {
		t.Fatal(err)
	}
	rules := apppolicy.Rules{Allow: []string{}, Block: []string{}}
	s.apps.request = &apppolicy.Request{Owner: "synthetic", Action: "focus", Rules: rules}
	s.apps.window = func(token string) (windowInfo, error) {
		if token != "win@synthetic" {
			return windowInfo{}, errWindowRef
		}
		return after, nil
	}
	args := map[string]any{"mode": "focus", "window": "win@synthetic"}
	permit, challenge := s.apps.authorizeAt("App", args, other)
	if permit != nil || challenge == nil || challenge.DesktopReview == nil {
		t.Fatal("focus skipped configured approval")
	}
	s.apps.request.Rules.Block = []string{target.id}
	s.apps.request.Full = true
	permit, denied := s.apps.authorizeAt("App", args, other)
	if permit != nil || denied == nil || !denied.IsError || denied.DesktopReview != nil {
		t.Fatal("focus bypassed blacklist in Full mode")
	}
}

func TestFailedScopedViewCannotFallBackToOlderScreenshot(t *testing.T) {
	workerActive.Store(true)
	defer workerActive.Store(false)
	s := probeServer{}
	s.shots.add(200, 100, 0, 0, 1)
	if res := s.toolSnapshot(map[string]any{"scope": "auto", "use_vision": true}); !res.IsError {
		t.Fatal("without a ready window/event observation fail closed")
	}
	if _, ok := s.shots.get(0); ok {
		t.Fatal("older screenshot still held coordinate authority")
	}
}
