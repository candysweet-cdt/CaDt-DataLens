//go:build windows

package engine

// WebView 控件与浏览器适配回归，全部用内存数据，不触发真实输入。
import (
	"errors"
	"strings"
	"testing"
)

func TestSparseObservation(t *testing.T) {
	n := Node{Role: "text", Name: "正文", Enabled: true, Rect: Rect{W: 50, H: 20}}
	button := n
	button.Role = "menuitem"
	button.Name = "系统菜单"
	hidden := n
	hidden.Offscreen = true
	hidden.Name = "hidden"
	for _, tc := range []struct {
		intent, query string
		want          int
		expanded      bool
	}{
		{"auto", "", 3, true}, {"auto", "正文", 2, true}, {"auto", "系统菜单", 1, false}, {"form", "", 0, false}, {"detail", "", 3, false},
	} {
		rows, expanded := observationRows([]Node{button, n, n, hidden}, nil, tc.intent, tc.query)
		if expanded != tc.expanded || len(rows) != tc.want || strings.Contains(strings.Join(rows, " "), "hidden") {
			t.Fatal(tc, rows)
		}
	}
}

func TestInvokeDispatchOnce(t *testing.T) {
	fail := errors.New("COM")
	for _, tc := range []struct {
		supported bool
		probe     error
		want      string
	}{{true, nil, "invoke"}, {false, nil, "click"}, {false, fail, ""}} {
		got := ""
		err := invokeOnce(tc.supported, tc.probe, func() error { got += "invoke"; return fail }, func() error { got += "click"; return fail })
		if got != tc.want || err != fail {
			t.Fatal(tc, got, err)
		}
	}
}

func TestRebindDynamicRef(t *testing.T) {
	old := Node{runtimeID: "old", AutomationID: "ok", Role: "button", Name: "确定", Class: "btn", parentPath: "dialog", Enabled: true, Rect: Rect{W: 20, H: 10}}
	next := old
	next.runtimeID = "new"
	next.Rect.X = 90
	if _, err := chooseRef(old, nil, []Node{next}); err != nil {
		t.Fatal(err)
	}
	if _, err := chooseRef(old, nil, []Node{next, next}); err != errAmbiguous {
		t.Fatal(err)
	}
	for _, change := range []func(*Node){func(n *Node) { n.Name = "取消" }, func(n *Node) { n.parentPath = "other" }, func(n *Node) { n.AutomationID = "" }, func(n *Node) { n.Enabled = false }, func(n *Node) { n.ItemStatus = "protected" }} {
		x := next
		change(&x)
		if _, err := chooseRef(old, nil, []Node{x}); err == nil {
			t.Fatal(x)
		}
	}
}

func TestWebDocumentProviders(t *testing.T) {
	for _, tc := range []struct {
		exe, framework, class string
		want                  bool
	}{
		{"quark.exe", "", "", true}, {"ChatGPT.exe", "Chrome", "", true}, {"custom.exe", "", "Chrome_RenderWidgetHostHWND", true}, {"notepad.exe", "Win32", "Edit", false}, {"app.exe", "", "", false},
	} {
		if webDocument(tc.exe, tc.framework, tc.class) != tc.want {
			t.Fatal(tc)
		}
	}
}
