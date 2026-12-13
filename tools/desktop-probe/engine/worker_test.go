//go:build windows

package engine

// Worker 边界、熔断、跨屏和不同缩放下的像素范围。无真实输入。
import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestWorkerHostOverlay(t *testing.T) {
	var events []string
	b := &overlayBridge{}
	b.write = func(msg any) {
		m := msg.(map[string]any)
		if m["method"] != "notifications/cadt/desktopOverlay" {
			t.Fatal(m)
		}
		p := m["params"].(map[string]any)
		event := p["event"].(string)
		events = append(events, event)
		switch event {
		case "click":
			if p["x"] != int32(-50) || p["y"] != int32(33) {
				t.Fatal(p)
			}
		case "suspend":
			b.acknowledge([]byte("0"))
			if b.pending.Load() == nil {
				t.Fatal("错误序号提前完成")
			}
			raw, _ := json.Marshal(p["seq"])
			b.acknowledge(raw)
			b.acknowledge(raw)
		}
	}
	hostOverlay.Store(b)
	defer hostOverlay.Store(nil)
	fireControlClick(-50, 33)
	resume := suspendControlOverlay()
	resume()
	if !slices.Equal(events, []string{"click", "suspend", "resume"}) || b.pending.Load() != nil {
		t.Fatal(events)
	}
}

func TestWorkerLimits(t *testing.T) {
	for _, raw := range []any{make([]any, 33), "[" + strings.Repeat("1,", 32) + "1]"} {
		if workerLimits("MultiSelect", map[string]any{"labels": raw}) == nil {
			t.Fatal("列表上限失效")
		}
	}
	for _, tool := range workerTools() {
		props := tool.InputSchema["properties"].(map[string]any)
		if props["save_path"] != nil || props["executable"] != nil {
			t.Fatal(tool.Name)
		}
	}
	for _, tc := range []struct {
		name, key string
		n         float64
		ok        bool
	}{
		{"Click", "clicks", 4, false}, {"Click", "clicks", 2, true}, {"Scroll", "wheel_times", 101, false}, {"Wait", "duration", 31, false}, {"Snapshot", "depth", 65, false}, {"Snapshot", "max_nodes", 5000, true},
	} {
		if (workerLimits(tc.name, map[string]any{tc.key: tc.n}) == nil) != tc.ok {
			t.Fatal(tc)
		}
	}
	var f workerFailures
	now := time.Now()
	for i := 0; i < 3; i++ {
		f.record(true, now)
	}
	if !f.until.Equal(now.Add(10 * time.Second)) {
		t.Fatal(f)
	}
}

func TestWorkerMixedScreenPixels(t *testing.T) {
	for _, dpi := range []int32{96, 120, 144, 192} {
		left := int32(-1200) * dpi / 96
		desktop := rect{left, -100, 1920, 1500}
		p, err := capturePlan(map[string]any{"region": []any{float64(left), -50.0, 100.0, 450.0}}, desktop, nil)
		if err != nil || p.bounds.Min.X != int(left) || p.bounds.Dx() != 100-int(left) {
			t.Fatal(dpi, p, err)
		}
	}
}

func TestWorkerRefusesOffDesktopPointer(t *testing.T) {
	workerInput.Store(&inputLease{foreground: ^uintptr(0)})
	defer workerInput.Store(nil)
	if err := checkPointerTarget(-32000, -32000); err == nil {
		t.Fatal("越界坐标不应被归一化为屏幕边缘")
	}
}

func TestWorkerHeldInputPairs(t *testing.T) {
	defer clear(heldInputs)
	trackHeld(newKeyInput(keybdInput{vk: 17}))
	trackHeld(newMouseInput(mouseInput{flags: mouseLeftDown}))
	if len(heldInputs) != 2 {
		t.Fatal(heldInputs)
	}
	trackHeld(newKeyInput(keybdInput{vk: 17, flags: keyUp}))
	trackHeld(newMouseInput(mouseInput{flags: mouseLeftUp}))
	if len(heldInputs) != 0 {
		t.Fatal(heldInputs)
	}
}
