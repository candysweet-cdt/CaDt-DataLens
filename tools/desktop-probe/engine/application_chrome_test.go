//go:build windows

package engine

import (
	"desktopprobe/apppolicy"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestChromeDefaultIdentity(t *testing.T) {
	for _, name := range []string{"chrome", " Chrome.EXE ", "谷歌浏览器", "Google Chrome"} {
		if !chromeAlias(name) {
			t.Fatal(name)
		}
	}
	for _, name := range []string{"edge", "Chrome Beta", "Browser", "Chrome.lnk", "chrome --foo"} {
		if chromeAlias(name) {
			t.Fatal(name)
		}
	}
	mock := func(path string) (appTarget, error) {
		return appTarget{id: path, image: path, name: "chrome.exe", stamp: "1"}, nil
	}
	signed := func(path string) bool { return true }
	roots := []string{`C:\Program Files`, `C:\PROGRAM FILES`}
	a, err := chooseChrome(roots, mock, signed)
	if err != nil || a.image != `C:\Program Files\Google\Chrome\Application\chrome.exe` {
		t.Fatal(a, err)
	}
	r := apppolicy.Defaults()
	if r.Verdict(a.id, false) != apppolicy.Confirm {
		t.Fatal("discovery must not allowlist browsers")
	}
	r.Block = []string{a.id}
	if r.Verdict(a.id, true) != apppolicy.Reject {
		t.Fatal("full must respect block")
	}
	if _, err = chooseChrome(roots, mock, func(string) bool { return false }); !errors.Is(err, errChromeInstall) {
		t.Fatal("signature")
	}
	if _, err = chooseChrome(roots, func(string) (appTarget, error) { return mock(`C:\Temp\chrome.exe`) }, signed); !errors.Is(err, errChromeInstall) {
		t.Fatal("redirection")
	}
	if _, err = chooseChrome(append(roots, `C:\Other`), mock, signed); !errors.Is(err, errAmbiguous) {
		t.Fatal("ambiguous")
	}
	n := 0
	if _, err = chooseChrome(roots, func(s string) (appTarget, error) {
		x, e := mock(s)
		n++
		if n > 1 {
			x.stamp = "2"
		}
		return x, e
	}, signed); !errors.Is(err, errChangedApp) {
		t.Fatal("change")
	}
	if _, err = shortcutTarget(a.id, "profile"); err == nil || !strings.Contains(err.Error(), "额外启动参数") {
		t.Fatal("parameterized shortcut")
	}
	if exe, err := os.Executable(); err == nil && signedChrome(exe) {
		t.Fatal("test binary is not Google Chrome")
	}
}

// Explicit opt-in for a read-only native check: no browser startup, profile
// access, shell link invocation or policy writes.
func TestChromeInstalledDiscovery(t *testing.T) {
	if os.Getenv("DATALENS_TEST_INSTALLED_CHROME") != "1" {
		t.Skip("opt in to installed Chrome check")
	}
	a, err := launchTarget("chrome")
	if err != nil || a.image == "" || a.id != a.image {
		t.Fatal("installed Chrome:", err)
	}
	if apppolicy.Defaults().Verdict(a.id, false) != apppolicy.Confirm {
		t.Fatal("must request approval")
	}
	// Drive the actual App preflight only; never invoke dispatch or launch.
	req := &apppolicy.Request{Rules: apppolicy.Defaults(), Owner: "fixture", Action: "app-1"}
	gate := appGate{request: req}
	args := map[string]any{"mode": "launch", "name": "chrome"}
	p, res := gate.authorizeAt("App", args, 0)
	if p != nil || res == nil || res.DesktopReview == nil || res.DesktopReview.ID != a.id {
		t.Fatal("expected review, not automatic permission")
	}
	req.Token = res.DesktopReview.Token
	p, res = gate.authorizeAt("App", args, 0)
	if p == nil || res != nil || p.appTarget != a {
		t.Fatal("review must bind to the same installed image")
	}
	req.Token = ""
	req.Full = true
	req.Rules.Block = []string{a.id}
	p, res = gate.authorizeAt("App", args, 0)
	if p != nil || res == nil || res.DesktopReview != nil || res.code != "app_blocked" {
		t.Fatal("deny must override Full")
	}
	t.Log("Verified installed Chrome, offline signer, version, App approval, target binding and Full deny; nothing launched")
}
