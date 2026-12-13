//go:build windows

package engine

// combo.go：列表行、单元格这类容器里常并排放着多个按钮（详细 / 删除、编辑 / 保存）。
// 按名称查找时容器和里面的按钮会一起命中，点容器中心就可能落在相邻的危险按钮上。
// 两条规则：后代里也有匹配的容器不作为点击目标（叶子优先）；点中心之前再查目标矩形里
// 是否并排放着多个可点控件，是就拒点并返回候选。

import (
	"fmt"
	"strings"
	"time"
)

// containsRect：inner 完全落在 outer 内（留 2 像素容差，边框和缩放会差一两个像素）。
func containsRect(outer, inner Rect) bool {
	const tolerance = 2
	return inner.X >= outer.X-tolerance && inner.Y >= outer.Y-tolerance &&
		inner.X+inner.W <= outer.X+outer.W+tolerance && inner.Y+inner.H <= outer.Y+outer.H+tolerance
}

// containerRole 是可能并排放多个控件的角色；按钮、输入框这类叶子不需要再查。
func containerRole(role string) bool {
	switch role {
	case "dataitem", "listitem", "treeitem", "group", "pane", "custom", "text", "table",
		"window", "document", "toolbar", "menu", "list", "datagrid", "tab", "appbar",
		"statusbar", "header", "semanticzoom":
		return true
	}
	return strings.HasPrefix(role, "type-")
}

// actionRole 是点中了就会触发操作或改变输入的控件。
func actionRole(role string) bool {
	switch role {
	case "button", "hyperlink", "menuitem", "checkbox", "radiobutton", "tabitem", "splitbutton", "image", "edit":
		return true
	}
	return false
}

// leafMatches 剔除后代里也有匹配的容器：行和行内按钮同时命中时，按钮才是目标。
func leafMatches(matches []Node) []Node {
	out := make([]Node, 0, len(matches))
	for i, n := range matches {
		covered := false
		for j, other := range matches {
			if i != j && other.Depth > n.Depth && containsRect(n.Rect, other.Rect) {
				covered = true
				break
			}
		}
		if !covered {
			out = append(out, n)
		}
	}
	return out
}

// comboThreat：目标矩形里是否有两个以上互不包含的可点控件。
// 第二个返回值是中心落在了哪一个上；中心不在任何候选上时为 nil。
func comboThreat(leaves []Node, center screenPoint) (bool, *Node) {
	for i := range leaves {
		for j := range leaves {
			if i == j || containsRect(leaves[i].Rect, leaves[j].Rect) || containsRect(leaves[j].Rect, leaves[i].Rect) {
				continue
			}
			point := Rect{X: center.x, Y: center.y, W: 1, H: 1}
			for k := range leaves {
				if containsRect(leaves[k].Rect, point) {
					return true, &leaves[k]
				}
			}
			return true, nil
		}
	}
	return false, nil
}

// comboLeaves 收集 target 矩形内有名称、可点的控件。遍历不完整时返回已找到的部分，由调用方决定。
func comboLeaves(c *uiaClient, win windowInfo, target Node) ([]Node, bool) {
	var leaves []Node
	scan, err := c.walkTree(win.HWND, walkOpts{Lean: true, Budget: 800 * time.Millisecond, Done: func() bool { return len(leaves) >= 4 }}, func(e obj, n Node) (bool, error) {
		if !n.Offscreen && n.Enabled && n.Name != "" && actionRole(n.Role) && containsRect(target.Rect, n.Rect) {
			leaves = append(leaves, n)
		}
		return false, nil
	})
	return leaves, err == nil && scan.Stop == ""
}

func comboCandidates(leaves []Node) string {
	var b strings.Builder
	for _, leaf := range leaves {
		x, y := leaf.Rect.Center()
		fmt.Fprintf(&b, "\n  %s %q center=(%d,%d)", leaf.Role, truncate(leaf.Name, 60), x, y)
	}
	return b.String()
}

const comboAdvice = "改用 Find(query=按钮全名, exact=true, role=button, action=click)、Click(loc=[x,y]) 或 Act。"

// guardTarget：按引用或编号定位到的目标若是容器，点击前同样过组合检查。没有目标（坐标落点）时不查。
func (s *probeServer) guardTarget(at located) *callResult {
	if at.target == nil || !containerRole(at.target.node.Role) {
		return nil
	}
	c, err := s.client()
	if err != nil {
		res := errResult(err.Error())
		return &res
	}
	return s.guardCombo(c, at.target.window, at.target.node)
}

// guardCombo 在点击容器之前检查。返回 nil 表示可以继续。
func (s *probeServer) guardCombo(c *uiaClient, win windowInfo, target Node) *callResult {
	if !containerRole(target.Role) {
		return nil
	}
	leaves, complete := comboLeaves(c, win, target)
	x, y := target.Rect.Center()
	threat, hit := comboThreat(leaves, screenPoint{x, y})
	if !threat {
		return nil
	}
	landing := "没有点击"
	if hit != nil {
		landing = fmt.Sprintf("中心会落在 %q 上，没有点击", truncate(hit.Name, 60))
	}
	res := errResult(fmt.Sprintf("目标 %q %s 是组合单元格，里面有 %d 个可点控件，%s。%s%s%s",
		truncate(target.Name, 60), target.Role, len(leaves), landing, comboAdvice, comboCandidates(leaves),
		map[bool]string{true: "", false: " 遍历未完成，候选可能不全。"}[complete]))
	res.code = "combo_container"
	return &res
}
