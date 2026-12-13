//go:build windows

package engine

// contract_test.go：不操作真实桌面，覆盖查找、编号、截图与输出契约。
// 真实 UIA 遍历由 test_contract.py 的独立 WinForms 夹具覆盖。

import (
	"image"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestProbeCaptureScope(t *testing.T) {
	desktop := rect{-200, 0, 100, 100}
	screens := []displayJSON{{Index: 0, Bounds: &rectJSON{Left: -200, Right: -100, Bottom: 100}}, {Index: 2, Bounds: &rectJSON{Right: 100, Bottom: 100}}}
	for _, tc := range []struct {
		name  string
		args  map[string]any
		valid bool
	}{
		{"negative", map[string]any{"region": []any{-200, 0, -100, 100}, "display": []any{99}}, true},
		{"outside", map[string]any{"region": []any{-201, 0, -100, 100}}, false},
		{"reverse", map[string]any{"region": []any{10, 0, 0, 10}}, false},
		{"fraction", map[string]any{"region": []any{0, 0, 10.5, 10}}, false},
		{"empty", map[string]any{"display": []any{}}, false},
		{"missing", map[string]any{"display": []any{1}}, false},
		{"invalid", map[string]any{"region": "bad"}, false},
	} {
		_, err := capturePlan(tc.args, desktop, screens)
		if (err == nil) != tc.valid {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
	p, err := capturePlan(map[string]any{"display": []any{0, 2}}, desktop, screens)
	if err != nil || len(p.parts) != 2 || p.bounds != pixels(desktop) {
		t.Fatal(p, err)
	}
	nodes := []Node{{Rect: Rect{-150, 0, 10, 10}}, {Rect: Rect{-80, 0, 10, 10}}, {Rect: Rect{10, 0, 10, 10}}}
	if len(p.filter(nodes)) != 2 {
		t.Fatal("包含未选屏幕")
	}
}

func TestProbeLabelGuard(t *testing.T) {
	var l labelCache
	n := Node{Role: "button", Name: "保存", Rect: Rect{10, 10, 60, 25}, Enabled: true}
	nodes := []Node{n, {Role: "text", Enabled: true, Rect: n.Rect}}
	l.number(nodes)
	drawn := drawLabels(image.NewRGBA(image.Rect(0, 0, 100, 100)), nodes, 0, 0)
	l.issue(windowInfo{}, drawn)
	ref, err := l.lookup(1)
	if err != nil || !ref.matches(n) {
		t.Fatal(err)
	}
	if _, err := l.lookup(2); err == nil {
		t.Fatal("静态文本不应签发")
	}
	if strings.Contains(formatNode(nodes[0]), "[1]") {
		t.Fatal("文本不应签发编号")
	}
	for _, change := range []func(*Node){
		func(m *Node) { m.Rect.X++ }, func(m *Node) { m.Enabled = false }, func(m *Node) { m.Offscreen = true },
		func(m *Node) { m.Name = "删除" }, func(m *Node) { m.Role = "edit" },
	} {
		m := n
		change(&m)
		if ref.matches(m) {
			t.Fatal(m)
		}
	}
	l.number(nodes)
	l.issue(windowInfo{}, nodes[:1])
	if _, err := l.lookup(1); err == nil {
		t.Fatal("沿用旧编号")
	}
}

func TestProbeFindFilter(t *testing.T) {
	f := findOpts{Name: "ok", Exact: true, Interactive: true}
	n := Node{Name: "OK", Enabled: true, Role: "button", Rect: Rect{1, 2, 3, 4}}
	if !f.match(n) {
		t.Fatal(n)
	}
	n.Role = "text"
	if f.match(n) {
		t.Fatal("静态文本不能点击")
	}
	f.Interactive = false
	if !f.match(n) {
		t.Fatal("等待文本应可查静态节点")
	}
	n.Enabled = false
	f.EnabledOnly = true
	if f.match(n) {
		t.Fatal("enabled 过滤失效")
	}
}

func TestProbeSnapshotIndex(t *testing.T) {
	var idx snapshotIndex
	now := time.Unix(123, 0)
	win := windowInfo{HWND: 1, PID: 42}
	nodes := []Node{}
	for i, name := range []string{"Save", "ſave", "Save As", "SAVE"} {
		nodes = append(nodes, Node{Name: name, Role: "button", Enabled: true, Rect: Rect{int32(i), 0, 5, 5}})
	}
	id := idx.store(win, nodes, now)
	for _, tc := range []struct {
		f    findOpts
		want int
	}{
		{findOpts{Name: "save", Exact: true, Max: 3}, 3},
		{findOpts{Name: "SAVE", Exact: true, Max: 2}, 2},
		{findOpts{Name: "ave", Max: 5}, 4},
		{findOpts{Name: "^save$", Regex: true, Max: 4}, 3},
	} {
		got, err := idx.search(win, id, tc.f, now)
		if err != nil || len(got) != tc.want {
			t.Fatalf("%+v: %v %v", tc, got, err)
		}
		for i := 1; i < len(got); i++ {
			if got[i].Rect.X <= got[i-1].Rect.X {
				t.Fatal("候选顺序改变")
			}
		}
	}
	moved := win
	moved.Rect.Left++
	for _, tc := range []struct {
		w   windowInfo
		seq int
		at  time.Time
	}{
		{moved, id, now}, {win, id + 1, now}, {win, id, now.Add(31 * time.Second)},
	} {
		if _, err := idx.search(tc.w, tc.seq, findOpts{}, tc.at); err == nil {
			t.Fatal("过期索引可用")
		}
	}
	idx.clear()
	if _, err := idx.search(win, id, findOpts{}, now); err == nil {
		t.Fatal("清空无效")
	}
}

func TestProbeWaitDelay(t *testing.T) {
	for _, tc := range []struct{ interval, cost, left, want time.Duration }{
		{50, 0, 100, 50}, {50, 800, 1000, 400}, {50, 2000, 1000, 500}, {1000, 200, 110, 110},
	} {
		got := waitDelay(tc.interval*time.Millisecond, tc.cost*time.Millisecond, tc.left*time.Millisecond)
		if got != tc.want*time.Millisecond {
			t.Fatalf("%v -> %v", tc, got)
		}
	}
}

func TestProbeEventCleanup(t *testing.T) {
	for i := 0; i < 100; i++ {
		changes, stop := watchWait("active_window", "")
		stop()
		if changes == nil {
			t.Fatal("无法注册前台通知")
		}
	}
	waitSignals.Range(func(key, value any) bool { t.Errorf("遗留通知句柄 %v", key); return false })
}

func TestProbeSafePNG(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.png")
	img := image.NewRGBA(image.Rect(0, 0, 10, 10))
	if err := saveNewPNG(img, path); err != nil {
		t.Fatal(err)
	}
	first, _ := os.ReadFile(path)
	img.Pix[0] = 255
	if err := saveNewPNG(img, path); err == nil {
		t.Fatal("覆盖已有文件")
	}
	last, _ := os.ReadFile(path)
	if len(first) == 0 || string(first) != string(last) {
		t.Fatal("文件内容已变")
	}
}
