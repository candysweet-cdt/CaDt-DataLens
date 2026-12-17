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

func TestWorkerLaunchCloseOption(t *testing.T) {
	found := false
	for _, tool := range workerTools() {
		if tool.Name != "App" {
			continue
		}
		found = true
		props := tool.InputSchema["properties"].(map[string]any)
		if props["close_with_worker"] == nil {
			t.Fatal("App schema 缺 close_with_worker")
		}
		if !strings.Contains(tool.Description, "close_with_worker") {
			t.Fatalf("App 描述应说明默认不随执行器关闭：%q", tool.Description)
		}
	}
	if !found {
		t.Fatal("缺 App 工具")
	}
	workerActive.Store(true)
	defer workerActive.Store(false)
	if launchAttr(false).CreationFlags&createBreakawayFromJob == 0 {
		t.Fatal("默认应脱离 Job 启动（执行器关闭后应用存活）")
	}
	if launchAttr(true).CreationFlags&createBreakawayFromJob != 0 {
		t.Fatal("close_with_worker=true 应留在 Job 内")
	}
}

func TestWorkerStopExitCodes(t *testing.T) {
	if stopExitCode("call timeout") != workerExitTimeout || stopExitCode("UIA timeout") != workerExitTimeout {
		t.Fatal("超时应使用可恢复的退出码 75")
	}
	for _, reason := range []string{"Ctrl+Alt+F10", "queue overflow", "host disconnected", "MCP cancellation"} {
		if stopExitCode(reason) != workerExitStop {
			t.Fatalf("%s 不应使用超时退出码", reason)
		}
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

// Worker schema：Click 有 window 参数（窗口内相对坐标），WaitFor 写明 30 秒上限与 ui_stable 降级口径。
func TestWorkerClickWindowAndWaitCap(t *testing.T) {
	found := map[string]bool{}
	for _, tool := range workerTools() {
		props := tool.InputSchema["properties"].(map[string]any)
		switch tool.Name {
		case "Click":
			found[tool.Name] = true
			if props["window"] == nil {
				t.Fatal("Click 缺 window 参数")
			}
			window, _ := props["window"].(map[string]any)["description"].(string)
			if !strings.Contains(window, "win@") || !strings.Contains(window, "foreground") || !strings.Contains(window, "window-relative loc") {
				t.Fatalf("Click window parameter must document both the foreground guard and relative location: %q", window)
			}
		case "WaitFor":
			found[tool.Name] = true
			timeout, _ := props["timeout"].(map[string]any)["description"].(string)
			if !strings.Contains(timeout, "30") {
				t.Fatalf("timeout 说明没写 30 秒上限：%q", timeout)
			}
			cond, _ := props["condition"].(map[string]any)["description"].(string)
			if !strings.Contains(cond, "600ms") {
				t.Fatalf("condition 说明没写 ui_stable 降级：%q", cond)
			}
			if !strings.Contains(tool.Description, "30s") {
				t.Fatalf("WaitFor 描述没写 30 秒上限：%q", tool.Description)
			}
		}
	}
	if !found["Click"] || !found["WaitFor"] {
		t.Fatal(found)
	}
	// 无标题弹层过滤：#32768 菜单、带 owner 的 WS_POPUP 列出，外壳与 tooltip 不列。
	if !isUntitledPopup("#32768", 0, 0) || !isUntitledPopup("Chrome_WidgetWin_1", 0x80000000, 123) {
		t.Fatal("菜单 / 带 owner 弹层应列出")
	}
	for _, tc := range []struct {
		class string
		style uint32
		owner uintptr
	}{
		{"tooltips_class32", 0x80000000, 1}, {"Progman", 0x80000000, 1}, {"Chrome_WidgetWin_1", 0x80000000, 0}, {"Chrome_WidgetWin_1", 0x10000000, 1},
	} {
		if isUntitledPopup(tc.class, tc.style, tc.owner) {
			t.Fatalf("%+v 不应列出", tc)
		}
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
