package mcp

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"desktopprobe/apppolicy"
)

func TestDesktopAppsSettingsAndVersion(t *testing.T) {
	root := t.TempDir()
	c := NewClient(Deps{ConfigDir: func() string { return root }})
	d, err := c.MCPDesktopApps("read", "")
	if err != nil || d.Check() != nil {
		t.Fatal(err, d)
	}
	for _, rule := range d.Allow {
		if strings.Contains(strings.ToLower(rule), "chrome") || strings.Contains(strings.ToLower(rule), "powershell") {
			t.Fatal(rule)
		}
	}
	v, err := c.MCPDesktopApps("save", `{"allow":[],"block":["C:\\Mock\\bad.exe"]}`)
	if err != nil || v.Revision != 1 || len(v.Allow) != 0 {
		t.Fatal(v, err)
	}
	path := c.deps.desktopAppPath()
	if _, err = saveAppRules(path, v, `C:\Mock\BAD.exe`); err == nil {
		t.Fatal("deny bypass")
	}
	if _, err = saveAppRules(path, v, `C:\Mock\real.exe`); err != nil {
		t.Fatal(err)
	}
	if _, err = saveAppRules(path, v, ""); err == nil {
		t.Fatal("stale overwrite")
	}
	next, err := c.MCPDesktopApps("read", "")
	if err != nil || next.Verdict(`C:\Mock\real.exe`, false) != apppolicy.Accept || next.Verdict(`C:\Mock\bad.exe`, true) != apppolicy.Reject {
		t.Fatal(next, err)
	}
	for _, bad := range []string{"app.exe", "*", `\\share\folder\app.exe`, `C:\Mock\..\app.exe`, `C:\Mock\app.exe:bad`, ""} {
		next.Allow = []string{bad}
		if _, err := saveAppRules(path, next, ""); err == nil {
			t.Fatal("accepted", bad)
		}
	}
	if err := os.WriteFile(path, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := c.MCPDesktopApps("read", ""); err == nil {
		t.Fatal("broken policy silently ignored")
	}
}

func TestDesktopAppsHostPrivateFields(t *testing.T) {
	raw := json.RawMessage(`{"__cadtDesktopReview":{"action":"abc"},"__cadtDesktopSession":"owner","__cadtDesktopScope":"auto","mode":"launch"}`)
	owner, scope, clean := desktopPayload(raw)
	if string(clean) != `{"mode":"launch"}` {
		t.Fatal(string(clean))
	}
	for _, s := range []string{scope, "read", "edit", "full", "unknown"} {
		ctx, choice, err := desktopAppContext(context.Background(), Deps{}, raw, owner, s)
		if err != nil || choice.Add || choice.Action != "abc" {
			t.Fatal(choice, err)
		}
		req := ctx.Value(appRequestKey{}).(*apppolicy.Request)
		if req.Owner != "owner" || req.Full != (s == "full") {
			t.Fatal(req)
		}
	}
	if _, _, err := desktopAppContext(context.Background(), Deps{}, []byte(`{"__cadtDesktopReview":{"add":true}}`), "o", "auto"); err == nil {
		t.Fatal("add without token")
	}
}

func TestDesktopAppsCommitRequiresCurrentSuccessfulWorker(t *testing.T) {
	root := t.TempDir()
	deps := Deps{ConfigDir: func() string { return root }}
	client := &mcpClient{}
	entry := &mcpServerEntry{name: "windows", client: client, worker: &desktopRuntime{owner: "a"}}
	m := &Manager{servers: map[string]*mcpServerEntry{"windows": entry}, deps: deps}
	path := deps.desktopAppPath()
	request := &apppolicy.Request{Owner: "a", Action: "op", Token: "ticket", Rules: apppolicy.Defaults()}
	ctx := context.WithValue(context.Background(), appRequestKey{}, request)
	const app = `C:\Mock\test.exe`
	for _, result := range []CallResult{{IsError: true, confirmedApp: app}, {}} {
		m.rememberDesktopApp(ctx, entry, client, &result)
		if result.AppSaved || result.AppStatus == "" {
			t.Fatal("must report failed save")
		}
	}
	stale := CallResult{confirmedApp: app}
	m.rememberDesktopApp(ctx, entry, &mcpClient{}, &stale)
	if stale.AppSaved || stale.AppStatus == "" {
		t.Fatal("stale client")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("wrote stale approval")
	}
	ok := CallResult{confirmedApp: app}
	m.rememberDesktopApp(ctx, entry, client, &ok)
	if !ok.AppSaved || ok.AppStatus == "" {
		t.Fatal(ok)
	}
	later := CallResult{confirmedApp: app}
	m.rememberDesktopApp(ctx, entry, client, &later)
	if later.AppSaved || later.AppStatus == "" {
		t.Fatal("stale version")
	}
}
