//go:build windows

package engine

// button_refresh.go：批量重读原生表单叶节点。先验证整批，再替换快照并重建索引。
// 采集时间不续期，歧义、超预算和刷新期间的新事件一律退回整树。
import (
	"fmt"
	"sync"
	"time"
)

func (r *findReuse) note(now time.Time) string {
	note := fmt.Sprintf("cached age_ms=%d (possibly stale)", now.Sub(r.index.at).Milliseconds())
	if r.refreshed != "" {
		note += " refreshed=" + r.refreshed
	}
	return note
}

type changeBatch struct {
	mu    sync.Mutex
	items map[uintptr]bool // true 表示可能改变层级或几何
}

func (d *changeBatch) record(h, event uintptr) bool {
	var structural bool
	switch event {
	case 0x8000, 0x8001, 0x8002, 0x8003, 0x8004, 0x800b:
		structural = true
	case 0x8006, 0x8007, 0x8008, 0x8009, 0x800a, 0x800c, 0x800e:
	default:
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.items == nil {
		d.items = make(map[uintptr]bool)
	}
	if _, ok := d.items[h]; !ok && len(d.items) >= 16 {
		return false
	}
	d.items[h] = d.items[h] || structural
	return true
}

func (d *changeBatch) take() map[uintptr]bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	items := d.items
	d.items = nil
	return items
}

func controlPosition(nodes []Node, h uintptr) int {
	pos := -1
	for i, n := range nodes {
		if h == 0 || n.HWND != h {
			continue
		}
		if pos >= 0 {
			return -2 // 同一 HWND 对应多行，不能按新增子窗口处理
		}
		pos = i
	}
	return pos
}

func leafPosition(nodes []Node, h uintptr) int {
	i := controlPosition(nodes, h)
	if i < 0 || (i+1 < len(nodes) && nodes[i+1].Depth > nodes[i].Depth) {
		return -1
	}
	switch nodes[i].Role {
	case "button", "edit", "checkbox", "radiobutton":
		return i
	}
	return -1
}

func (r *findReuse) refreshChanged(c *uiaClient, win windowInfo, age time.Duration) bool {
	batch := r.dirty.take()
	if len(batch) == 0 {
		return true
	}
	frame := r.frame
	frame.Nodes = append([]Node(nil), frame.Nodes...)
	kind, ok := applyChanges(c, win, &frame, batch)
	if !ok || len(r.dirty.take()) > 0 || !r.valid(win, age, time.Now()) {
		return false
	}
	current, err := inspectWindow(win.HWND)
	if err != nil || current != win {
		return false
	}
	r.frame = frame
	r.index.store(win, frame.Nodes, r.index.at)
	r.refreshed = kind
	return true
}

func applyChanges(c *uiaClient, win windowInfo, frame *snapResult, batch map[uintptr]bool) (string, bool) {
	for h, structural := range batch {
		if structural || leafPosition(frame.Nodes, h) < 0 {
			return "subtree", refreshContainer(c, win, frame, batch)
		}
	}
	kind := fmt.Sprintf("controls(%d)", len(batch))
	err := c.do(func() error {
		for h := range batch {
			i := leafPosition(frame.Nodes, h)
			old := frame.Nodes[i]
			next, err := c.formChild(win, h)
			if err != nil || next.Role != old.Role || next.Rect != old.Rect {
				return fmt.Errorf("表单控件已变化")
			}
			next.ID, next.Depth, next.HWND = old.ID, old.Depth, h
			frame.Nodes[i] = next
			if len(batch) == 1 {
				kind = next.Role
			}
		}
		return nil
	})
	return kind, err == nil
}
