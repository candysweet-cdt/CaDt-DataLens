//go:build windows

package engine

// P8/P9 的预览、视觉摘要、动作参数与接管拒绝测试。
import (
	"image"
	"testing"
	"time"
)

func TestProbeAdaptivePreview(t *testing.T) {
	h := Node{HWND: 2, Role: "button", Name: "Press", runtimeID: "id", Enabled: true, Rect: Rect{W: 1, H: 2}}
	got := captionCandidates([]Node{h}, "PRE")
	if len(got) != 1 || got[0].runtimeID != "" || interactiveNode(got[0]) || len(captionCandidates([]Node{h}, "no")) != 0 {
		t.Fatal(got)
	}
}

func TestProbeVisualTiles(t *testing.T) {
	now := time.Now()
	img := image.NewRGBA(image.Rect(0, 0, 69, 65))
	win := windowInfo{HWND: 1, PID: 2}
	b, area := (visualBase{}).compare(img, win, rect{}, now)
	if area != img.Bounds() {
		t.Fatal(area)
	}
	if _, area = b.compare(img, win, rect{}, now); !area.Empty() {
		t.Fatal(area)
	}
	img.Pix[img.PixOffset(66, 64)] = 11
	if _, area = b.compare(img, win, rect{}, now); area != image.Rect(64, 64, 69, 65) {
		t.Fatal(area)
	}
	for _, tc := range []struct {
		w  windowInfo
		at time.Time
	}{{win, now.Add(30 * time.Second)}, {windowInfo{HWND: 2}, now}} {
		if _, area = b.compare(img, tc.w, rect{}, tc.at); area != img.Bounds() {
			t.Fatal(area)
		}
	}
}

func TestProbeActionGuards(t *testing.T) {
	for _, tc := range []struct {
		action, when string
		ok           bool
	}{
		{"invoke", "checked", false}, {"check", "unchecked", true}, {"uncheck", "enabled", false}, {"verify", "unchecked", false}, {"expand", "collapsed", true}, {"set_value", "checked", false},
	} {
		_, err := parseStep(map[string]any{"query": "a", "action": tc.action, "when": tc.when})
		if (err == nil) != tc.ok {
			t.Fatal(tc, err)
		}
	}
	for _, bad := range []any{true, nil, "bad", map[string]any{}, []any{}} {
		if _, err := parseBatch(map[string]any{"window": "w", "actions": []any{map[string]any{"query": "x", "action": "invoke"}}, "after": bad}); err == nil {
			t.Fatal(bad)
		}
	}
	stamp, err := inputStamp()
	if err != nil {
		t.Fatal(err)
	}
	if (batchStep{input: stamp - 1}).checkInput() == nil {
		t.Fatal("未拒绝接管")
	}
}
