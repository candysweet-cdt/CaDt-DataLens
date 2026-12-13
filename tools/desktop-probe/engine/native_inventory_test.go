//go:build windows

package engine

// 原生清单保留重名和原生顺序，禁止混用 UIA 快照选项。
import (
	"strings"
	"testing"
)

func TestProbeNativeInventory(t *testing.T) {
	for _, key := range []string{"since_id", "use_vision", "max_age_ms", "save_path", "include_actions", "max_nodes", "region", "window"} {
		args := map[string]any{"native_buttons": true, key: 1}
		if !nativeInventory(args).IsError {
			t.Error(key)
		}
	}
	n := Node{Name: "a\nb", Role: "button", Rect: Rect{-100, 20, 80, 25}, Enabled: true}
	m := n
	m.Rect.X = 1
	got := formatNativeInventory("Title", []Node{n, m})
	if !strings.HasSuffix(got, "count=2\nbutton \"a\\nb\" rect=(-100,20,80,25)\nbutton \"a\\nb\" rect=(1,20,80,25)") {
		t.Fatal(got)
	}
	if !strings.HasSuffix(formatNativeInventory("Title", nil), "count=0") {
		t.Fatal("empty")
	}
}
