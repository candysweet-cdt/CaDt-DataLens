//go:build windows

package engine

// subtree_refresh.go：仅替换归属明确的原生组或面板，保留窗口树的顺序与绝对深度。
// 多个容器、父子关系不明、遍历截断或超出原有预算时改由调用方重读窗口。
import (
	"strings"
	"unsafe"
)

var refreshParent = user32.NewProc("GetParent")

func localContainer(n Node) bool {
	return n.HWND != 0 && (n.Role == "group" || n.Role == "pane")
}

func containingRow(nodes []Node, h uintptr) int {
	i := controlPosition(nodes, h)
	if i == -2 || h == 0 {
		return -1
	}
	if i >= 0 && localContainer(nodes[i]) {
		return i
	}
	if i >= 0 {
		for j := i - 1; j >= 0; j-- {
			if nodes[j].Depth >= nodes[i].Depth {
				continue
			}
			if nodes[j].Depth == nodes[i].Depth-1 && localContainer(nodes[j]) {
				return j
			}
			return -1
		}
		return -1
	}
	parent, _, _ := refreshParent.Call(h)
	j := controlPosition(nodes, parent)
	if j >= 0 && localContainer(nodes[j]) {
		return j
	}
	return -1
}

func refreshContainer(c *uiaClient, win windowInfo, frame *snapResult, batch map[uintptr]bool) bool {
	pos := -1
	for h := range batch {
		i := containingRow(frame.Nodes, h)
		if i < 0 || (pos >= 0 && pos != i) {
			return false
		}
		pos = i
	}
	if pos < 0 {
		return false
	}
	root := frame.Nodes[pos]
	// WinForms 的静态提示可能与容器一起变化，却不发送名称事件。
	// 标题无法对账时不拼接旧帧，直接回退窗口采集。
	for _, n := range frame.Nodes {
		if n.Role != "text" {
			continue
		}
		if n.HWND == 0 {
			return false
		}
		class := nativeClass(n.HWND)
		if (class != "static" && !strings.HasPrefix(class, "windowsforms10.static.")) || strings.TrimSpace(windowTitle(n.HWND)) != n.Name {
			return false
		}
	}
	inside, _, _ := probeIsChild.Call(win.HWND, root.HWND)
	var pid uint32
	procGetWindowThreadProcID.Call(root.HWND, uintptr(unsafe.Pointer(&pid)))
	if inside == 0 || pid != win.PID || root.Depth >= defaultTreeDepth {
		return false
	}
	sub, err := c.snapshot(root.HWND, walkOpts{MaxDepth: defaultTreeDepth - root.Depth, MaxNodes: 512, TrackControls: true}, false)
	if err != nil || sub.Stop != "" || sub.Root.Offscreen || sub.Root.Role != root.Role || sub.Root.Rect != root.Rect {
		return false
	}
	return replaceSubtree(frame, pos, sub)
}

func replaceSubtree(frame *snapResult, pos int, sub snapResult) bool {
	root := frame.Nodes[pos]
	end := pos + 1
	for end < len(frame.Nodes) && frame.Nodes[end].Depth > root.Depth {
		end++
	}
	// 只扣除确定访问过的可见行，未知的离屏开销保守计入。
	visited := frame.Visited - (end - pos - 1) + sub.Visited
	if visited > 2000 || visited < 0 {
		return false
	}
	rows := make([]Node, 0, len(frame.Nodes)-(end-pos-1)+len(sub.Nodes))
	rows = append(rows, frame.Nodes[:pos]...)
	sub.Root.Depth, sub.Root.HWND = root.Depth, root.HWND
	rows = append(rows, sub.Root)
	for _, n := range sub.Nodes {
		if n.Depth < 1 || n.Depth+root.Depth > defaultTreeDepth {
			return false
		}
		n.Depth += root.Depth
		rows = append(rows, n)
	}
	rows = append(rows, frame.Nodes[end:]...)
	for i := range rows {
		rows[i].ID = i + 1
	}
	frame.Nodes, frame.Visited = rows, visited
	return true
}
