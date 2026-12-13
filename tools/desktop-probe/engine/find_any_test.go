//go:build windows

package engine

// 原生标题、坐标只作提示。UIA 的可访问名称、类型和可用性必须独立核对。
import "testing"

func TestProbeVerifiedButton(t *testing.T) {
	hint := Node{Name: "Alpha", Role: "button", Enabled: true, Rect: Rect{W: 10, H: 10}}
	f := findOpts{Name: "alpha", Exact: true, Interactive: true}
	for _, tc := range []struct {
		name   string
		change func(*Node)
		want   bool
	}{
		{"ok", func(*Node) {}, true},
		{"accessible name", func(n *Node) { n.Name = "Other" }, false},
		{"role", func(n *Node) { n.Role = "edit" }, false},
		{"moved", func(n *Node) { n.Rect.X++ }, false},
		{"disabled", func(n *Node) { n.Enabled = false }, false},
		{"offscreen", func(n *Node) { n.Offscreen = true }, false},
	} {
		n := hint
		tc.change(&n)
		if verifiedButton(n, hint, f) != tc.want {
			t.Error(tc.name)
		}
	}
}
