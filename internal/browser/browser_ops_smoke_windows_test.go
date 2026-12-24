//go:build windows

package browser

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// Opt in only. New non-activating offscreen test parent and t.TempDir profile;
// no live tabs, real accounts, clipboard, device input, or remote requests.
func TestBrowserActionNative(t *testing.T) {
	if os.Getenv("DATALENS_BROWSER_LOCAL_SMOKE") != "1" {
		t.Skip("local synthetic WebView2 test")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, `<!doctype html><title>Sample</title>
        <style>body{background:white;color:black;font:16px Arial}a{color:black}*{accent-color:black}button{font:24px Arial;padding:20px;margin:25px}</style>
        <input id="search" aria-label="Search" type="search" value="PRIVATE_VALUE">
        <select id="sort" aria-label="Sort"><option value="name">Name</option><option value="price">Price</option></select>
        <button id="filter" type="button" onclick="document.querySelector('#ready').hidden=false">Filter</button>
        <button id="unsafe" type="submit">Delete</button>
        <div hidden id="ready">Ready</div><textarea>HIDDEN_NOTE</textarea>
        <a href="/mock?token=SECRET123">Public</a><div style="height:1200px"></div>`)
	}))
	defer srv.Close()
	hwnd := hiddenTestWindow(t)
	if hwnd == 0 {
		t.Fatal("missing test parent")
	}
	defer procBrowserPostMessageW.Call(hwnd, hiddenTestWMQuit, 0, 0)
	app := NewHost(Deps{VisibleProfileRoot: t.TempDir(), ParentForCall: func(ctx context.Context) uintptr {
		if ctx == nil {
			return 0
		}
		return hwnd
	}})
	ctx := context.Background()
	const id = "t-action"
	if _, err := app.BrowserOpen(ctx, id, "about:blank", "sess-local", false); err != nil {
		t.Fatal(err)
	}
	defer browserTestCloseProfile(t, app, id)
	if err := app.BrowserSetBounds(id, 5, 5, 800, 540, 0, 0); err != nil {
		t.Fatal(err)
	}
	if err := app.BrowserNavigate(id, srv.URL+"/items"); err != nil {
		t.Fatal(err)
	}
	getState := func() map[string]any {
		t.Helper()
		st, e := app.BrowserState(id)
		if e != nil {
			t.Fatal(e)
		}
		return st
	}
	runBrowserNodeEntry(t, app, id)
	if err := app.BrowserNavigate(id, srv.URL+"/items"); err != nil {
		t.Fatal(err)
	}
	st := getState()
	epoch, rawURL := st["pageEpoch"].(string), st["url"].(string)
	index := 0
	send := func(kind string, p map[string]any) map[string]any {
		index++
		body, _ := json.Marshal(browserActionRequest{Session: "local", URL: rawURL, Kind: kind, Params: p})
		result, e := app.BrowserAction(ctx, id, epoch, fmt.Sprintf("request-%04d", index), string(body), 3000)
		if e != nil {
			t.Fatal(e)
		}
		return result
	}
	do := func(kind string, p map[string]any) map[string]any {
		t.Helper()
		response := send(kind, p)
		if response["status"] != "done" {
			t.Fatalf("kind=%s response=%v", kind, response)
		}
		return response["value"].(map[string]any)
	}
	ev := func(script string) string {
		t.Helper()
		v, e := app.BrowserEval(id, script)
		if e != nil {
			t.Fatal(e)
		}
		return v
	}
	if app.actionOwner(nil, id) != nil {
		t.Fatal("owner fallback accepted")
	}
	other := NewHost(Deps{ParentForCall: func(context.Context) uintptr { return hwnd + 1 }})
	if other.BrowserConfigureActions(ctx, id, false, true) == nil {
		t.Fatal("cross-window configuration accepted")
	}
	otherBody, _ := json.Marshal(browserActionRequest{Session: "other", URL: rawURL, Kind: "check", Params: map[string]any{"action": "scroll", "byPx": 1}})
	denied, _ := app.BrowserAction(ctx, id, epoch, "other-session", string(otherBody), 1000)
	if denied["status"] != "not_sent" {
		t.Fatal("other session accepted")
	}
	empty := map[string]any{}
	snap := do("snapshot", empty)
	data, _ := json.Marshal(snap)
	for _, s := range []string{"SECRET123", "PRIVATE_VALUE", "HIDDEN_NOTE"} {
		if strings.Contains(string(data), s) {
			t.Fatal("private value exposed")
		}
	}
	if len(snap["controls"].([]any)) < 3 {
		t.Fatal("missing mock controls")
	}
	if do("check", map[string]any{"action": "click", "selector": "#unsafe"})["ok"] == true {
		t.Fatal("unsafe target")
	}
	for _, p := range []map[string]any{
		{"action": "type", "selector": "#search", "text": "apples"},
		{"action": "select", "selector": "#sort", "value": "price"},
		{"action": "click", "selector": "#filter"},
	} {
		check := do("check", p)
		if check["ok"] != true {
			t.Fatal("preflight", check)
		}
		p["hallmark"] = check["hallmark"]
		if do("apply", p)["ok"] != true {
			t.Fatal("apply")
		}
	}
	if do("probe", map[string]any{"selector": "#ready", "state": "visible"})["matched"] != true {
		t.Fatal("missing effect")
	}
	p := map[string]any{"action": "click", "selector": "#filter"}
	p["hallmark"] = do("check", p)["hallmark"]
	ev("document.querySelector('#filter').outerHTML=document.querySelector('#filter').outerHTML")
	if do("apply", p)["ok"] == true {
		t.Fatal("replaced element reused")
	}
	if err := app.BrowserConfigureActions(ctx, id, false, true); err != nil {
		t.Fatal(err)
	}
	epoch = getState()["pageEpoch"].(string)
	if send("check", p)["status"] != "not_sent" {
		t.Fatal("disabled batch ran")
	}
	if err := app.BrowserConfigureActions(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	epoch = getState()["pageEpoch"].(string)
	cue := func() { do("cursor", map[string]any{"selector": "#filter"}) }
	cue()
	if ev("!!document.querySelector('canvas')") != "false" {
		t.Fatal("background cue")
	}
	// The test is deliberately never the OS foreground window. Inject only
	// the foreground predicate, not the DOM, rendering or capture paths.
	old := foregroundBrowserOwner
	defer func() { foregroundBrowserOwner = old }()
	foregroundBrowserOwner = func(owner uintptr) bool { return owner == hwnd }
	shotPixels := func(base string) int {
		t.Helper()
		pic, e := png.Decode(base64.NewDecoder(base64.StdEncoding, strings.NewReader(base)))
		if e != nil {
			t.Fatalf("invalid png (length %d): %v", len(base), e)
		}
		n := 0
		for y := 0; y < pic.Bounds().Dy(); y++ {
			for x := 0; x < pic.Bounds().Dx(); x++ {
				red, green, blue, _ := pic.At(x, y).RGBA()
				if blue > 40000 && blue > red+14000 && green > 14000 {
					n++
				}
			}
		}
		return n
	}
	for _, vp := range []int{0, 1024} {
		if err := app.BrowserSetBounds(id, 5, 5, 800, 540, vp, vp*2/3); err != nil {
			t.Fatal(err)
		}
		time.Sleep(120 * time.Millisecond)
		blank, e := app.BrowserCaptureScreenshot(id)
		if e != nil {
			t.Fatal(e)
		}
		baseN := shotPixels(blank)
		cue()
		if ev(`(()=>{const c=document.querySelector("canvas"),el=document.querySelector('#filter'),r=el.getBoundingClientRect();return !!c && c.inert && c.getAttribute("aria-hidden")==='true' && getComputedStyle(c).pointerEvents==='none' && document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===el;})()`) != "true" {
			t.Fatal("missing cue or hit test intercepted")
		}
		var raw string
		time.Sleep(65 * time.Millisecond)
		if e := browserHostRun(func() { raw, _ = wvCaptureScreenshot(browserGet(id).webview, time.Second) }); e != nil {
			t.Fatal(e)
		}
		n := shotPixels(raw)
		if n < baseN+10 {
			t.Fatalf("cue not painted: %d", n)
		}
		ai, e := app.BrowserCaptureScreenshot(id)
		if e != nil {
			t.Fatal(e)
		}
		aiN := shotPixels(ai)
		cue()
		time.Sleep(60 * time.Millisecond)
		freeze, e := app.BrowserSnapshot(id)
		if e != nil {
			t.Fatal(e)
		}
		freezeN := shotPixels(freeze)
		if aiN != baseN || freezeN != baseN || blank != ai || blank != freeze {
			t.Fatalf("dirty screenshots base=%d cue=%d ai=%d menu=%d", baseN, n, aiN, freezeN)
		}
		t.Logf("viewport=%d cue delta pixels=%d clean AI/menu delta=%d/%d, PNG bytes equal pristine", vp, n-baseN, aiN-baseN, freezeN-baseN)
	}
	cue()
	if ev(`(()=>{const target=document.querySelector('#filter'),r=target.getBoundingClientRect();let seen=0;target.addEventListener('click',()=>seen++,{once:true});document.elementFromPoint(r.left+r.width/2,r.top+r.height/2).click();return seen;})()`) != "1" {
		t.Fatal("hit-tested click failed")
	}
	if err := app.BrowserConfigureActions(ctx, id, false, false); err != nil {
		t.Fatal(err)
	}
	if ev("!!document.querySelector('canvas')") != "false" {
		t.Fatal("cue survived takeover")
	}
	if err := app.BrowserConfigureActions(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	epoch = getState()["pageEpoch"].(string)
	cue()
	ev("window.scrollBy(0,50)")
	time.Sleep(75 * time.Millisecond)
	if ev("!!document.querySelector('canvas')") != "false" {
		t.Fatal("cue survived scroll")
	}
	ev("window.scrollTo(0,0)")
	time.Sleep(50 * time.Millisecond)
	cue()
	if err := app.BrowserNavigate(id, rawURL); err != nil {
		t.Fatal(err)
	}
	if ev("!!document.querySelector('canvas')") != "false" {
		t.Fatal("cue survived navigation")
	}
	if send("snapshot", empty)["status"] != "not_sent" || getState()["pageEpoch"] == epoch {
		t.Fatal("stale epoch accepted after same-URL reload")
	}
}
