//go:build windows

package browser

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"testing"
	"time"
)

// Run the production TS menu and tool entry with an allowlisted transport to
// the same real Host methods as Wails. No real process or user tab is selected.
func runBrowserNodeEntry(t *testing.T, h *Host, id string) {
	t.Helper()
	ctx, stop := context.WithTimeout(context.Background(), 25*time.Second)
	defer stop()
	node := exec.CommandContext(ctx, "node", "../../frontend/test/ai/tools/browser-native.fixture.mjs")
	stderr := new(limitedBrowserLog)
	node.Stderr = stderr
	in, e := node.StdinPipe()
	if e != nil {
		t.Fatal(e)
	}
	out, e := node.StdoutPipe()
	if e != nil {
		t.Fatal(e)
	}
	if e = node.Start(); e != nil {
		t.Fatal(e)
	}
	lines := bufio.NewScanner(out)
	done := false
	for lines.Scan() {
		var m struct {
			Method string
			Args   []any
			Stats  map[string]int
		}
		if json.Unmarshal(lines.Bytes(), &m) != nil {
			t.Fatal("bad fixture request")
		}
		if m.Method == "done" {
			t.Logf("one production handler, four steps: %v", m.Stats)
			done = true
			break
		}
		a := m.Args
		if len(a) < 1 || a[0] != id {
			t.Fatal("unknown fixture tab")
		}
		var result any
		switch m.Method {
		case "BrowserState":
			result, e = h.BrowserState(id)
		case "BrowserAction":
			result, e = h.BrowserAction(ctx, id, a[1].(string), a[2].(string), a[3].(string), int(a[4].(float64)))
		case "BrowserConfigureActions":
			e = h.BrowserConfigureActions(ctx, id, a[1].(bool), a[2].(bool))
		case "BrowserCancelAction":
			e = h.BrowserCancelAction(ctx, id, a[1].(string))
		default:
			t.Fatal("unknown method")
		}
		if e != nil {
			t.Fatal(e)
		}
		b, _ := json.Marshal(result)
		if _, e = fmt.Fprintln(in, string(b)); e != nil {
			t.Fatal(e)
		}
	}
	_ = in.Close()
	if node.Wait() != nil || !done {
		t.Fatalf("Node entry: %s", string(*stderr))
	}
}

type limitedBrowserLog []byte

func (l *limitedBrowserLog) Write(p []byte) (int, error) {
	*l = append(*l, p[:min(len(p), 2048-len(*l))]...)
	return len(p), nil
}
