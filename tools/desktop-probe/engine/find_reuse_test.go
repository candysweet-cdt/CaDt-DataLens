//go:build windows

package engine

// 确认过期、窗口变化和监听中断都清理索引，重复清理不重复释放。
import (
	"testing"
	"time"
)

func TestSnapshotReuseOptions(t *testing.T) {
	for _, tc := range []struct {
		args map[string]any
		want time.Duration
	}{
		{nil, 0},
		{map[string]any{"max_age_ms": 3000, "since_id": 2}, 3 * time.Second},
		{map[string]any{"max_age_ms": 1, "use_vision": false}, time.Millisecond},
	} {
		if got, err := snapshotReuseAge(tc.args); err != nil || got != tc.want {
			t.Fatal(tc, got, err)
		}
	}
	for k, v := range map[string]any{"max_age_ms": 3001, "use_ui_tree": false, "use_vision": true, "save_path": "x.png", "include_actions": true, "include_offscreen": true, "depth": 2, "max_nodes": 4, "region": []int{1, 2, 3, 4}, "display": []int{1}} {
		args := map[string]any{"max_age_ms": 100}
		args[k] = v
		if _, err := snapshotReuseAge(args); err == nil {
			t.Error(k)
		}
	}
}

func TestButtonRefresh(t *testing.T) {
	high := uintptr(110)
	high <<= 32
	sink := watchSink{changes: make(chan struct{}, 1), dirty: new(changeBatch)}
	sink.notify(high|0x800c, high|1, 0, high)
	_, tracked := sink.dirty.take()[high|1]
	if len(sink.changes) != 0 || !tracked {
		t.Fatal("WinEvent 字段位宽错误")
	}
	for _, tc := range []struct {
		event, hwnd, child uintptr
		obj                int32
		full               bool
	}{
		{0x800c, 1, 0, -4, false}, {0x800a, 1, 0, 0, false}, {0x800c, 2, 0, -4, false},
		{0x8000, 1, 0, 0, false}, {0x8001, 1, 0, 0, false}, {0x800c, 1, 1, -4, true},
		{0x800c, 0, 0, 0, true}, {0x800c, 1, 0, -9, true}, {0x800b, 1, 0, 0, false},
	} {
		s := watchSink{changes: make(chan struct{}, 1), dirty: new(changeBatch)}
		s.notify(0x800c, 1, -4, 0)
		s.notify(tc.event, tc.hwnd, tc.obj, tc.child)
		if (len(s.changes) > 0) != tc.full || len(s.dirty.take()) == 0 {
			t.Error(tc)
		}
	}
	button := Node{HWND: 1, Depth: 1, Role: "button"}
	for _, tc := range []struct {
		nodes []Node
		want  int
	}{
		{nil, -1}, {[]Node{button}, 0}, {[]Node{button, button}, -1},
		{[]Node{button, {Depth: 2}}, -1}, {[]Node{{HWND: 1, Role: "edit"}}, 0},
	} {
		if got := leafPosition(tc.nodes, 1); got != tc.want {
			t.Error(tc, got)
		}
	}
}

func TestChangeBatch(t *testing.T) {
	if containingRow([]Node{{HWND: 1}, {HWND: 1}}, 1) != -1 {
		t.Fatal("句柄重复时不可猜测容器")
	}
	if (walkOpts{}).withDefaults().MaxDepth != 32 || (walkOpts{MaxDepth: 14}).withDefaults().MaxDepth != 14 {
		t.Fatal("深度预算失效")
	}
	d := new(changeBatch)
	for h := uintptr(1); h <= 16; h++ {
		if !d.record(h, 0x800c) {
			t.Fatal(h)
		}
	}
	if d.record(17, 0x800c) || !d.record(1, 0x8004) || !d.record(1, 0x800a) {
		t.Fatal("budget")
	}
	got := d.take()
	if len(got) != 16 || !got[1] || len(d.take()) != 0 {
		t.Fatal(got)
	}
	for _, n := range []int{0, 1, 3} {
		f := snapResult{Visited: 4, Nodes: []Node{{Depth: 1}, {Depth: 2, HWND: 5, Role: "group"}, {Depth: 3, HWND: 6}, {Depth: 1, Name: "end"}}}
		sub := snapResult{Root: Node{Role: "group"}, Visited: n}
		for i := 0; i < n; i++ {
			sub.Nodes = append(sub.Nodes, Node{Depth: 1})
		}
		if containingRow(f.Nodes, 6) != 1 || !replaceSubtree(&f, 1, sub) || f.Visited != 3+n || len(f.Nodes) != 3+n || f.Nodes[2+n].Name != "end" || f.Nodes[2+n].ID != 3+n || f.Nodes[1].HWND != 5 {
			t.Fatal(n)
		}
	}
}

func TestFindReuse(t *testing.T) {
	now := time.Now()
	w := windowInfo{HWND: 1, PID: 2}
	for _, tc := range []struct {
		name        string
		win         windowInfo
		elapsed     time.Duration
		dirty, want bool
	}{
		{"hit", w, 99 * time.Millisecond, false, true},
		{"deadline", w, 100 * time.Millisecond, false, false},
		{"event", w, 0, true, false},
		{"pid", windowInfo{HWND: 1, PID: 3}, 0, false, false},
		{"hwnd", windowInfo{HWND: 2, PID: 2}, 0, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch := make(chan struct{}, 1)
			if tc.dirty {
				ch <- struct{}{}
			}
			stops := 0
			r := findReuse{events: ch, stop: func() { stops++ }}
			r.index.store(w, nil, now)
			if r.valid(tc.win, 100*time.Millisecond, now.Add(tc.elapsed)) != tc.want || (r.index.names != nil) != tc.want {
				t.Fatal("incorrect reuse")
			}
			r.clear()
			if stops != 1 {
				t.Fatalf("stop count %d", stops)
			}
		})
	}
}
