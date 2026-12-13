//go:build windows

package engine

// annotate.go：在 Snapshot 截图上给可交互元素画编号框（仅标注图签发编号）。

import (
	"image"
	"image/color"
	"strconv"
)

var (
	annoBox   = color.RGBA{R: 255, G: 82, B: 82, A: 235}
	annoBadge = color.RGBA{R: 20, G: 22, B: 28, A: 240}
	annoText  = color.RGBA{R: 250, G: 250, B: 252, A: 255}
)

// interactiveNode 是"值得画框"的判定：轮不到文本/面板这类被动节点，避免截图被框满。
func interactiveNode(n Node) bool {
	if n.Offscreen || !n.Enabled || n.Rect.Empty() {
		return false
	}
	if len(n.Actions) > 0 {
		return true
	}
	switch n.Role {
	case "button", "checkbox", "radiobutton", "combobox", "edit", "hyperlink",
		"menuitem", "tabitem", "listitem", "treeitem", "splitbutton", "slider", "dataitem":
		return true
	}
	return false
}

func strokeRect(img *image.RGBA, x0, y0, x1, y1 int, c color.RGBA) {
	fillRect(img, x0, y0, x1, y0+1, c)
	fillRect(img, x0, y1-1, x1, y1, c)
	fillRect(img, x0, y0, x0+1, y1, c)
	fillRect(img, x1-1, y0, x1, y1, c)
}

// annotateNodes 在 img 上按 origin 偏移画编号框，返回实际标注的元素数。
// 仅返回实际标注的节点。
func annotateNodes(img *image.RGBA, nodes []Node, originX, originY int32) int {
	return len(drawLabels(img, nodes, originX, originY))
}
func drawLabels(img *image.RGBA, nodes []Node, originX, originY int32) []Node {
	bounds := img.Bounds()
	var drawn []Node
	for _, n := range nodes {
		cx, cy := n.Rect.Center()
		if !interactiveNode(n) || !image.Pt(int(cx-originX), int(cy-originY)).In(bounds) {
			continue
		}
		x0 := int(n.Rect.X - originX)
		y0 := int(n.Rect.Y - originY)
		x1 := x0 + int(n.Rect.W)
		y1 := y0 + int(n.Rect.H)
		if x1 <= bounds.Min.X || y1 <= bounds.Min.Y || x0 >= bounds.Max.X || y0 >= bounds.Max.Y {
			continue
		}
		if x1-x0 < 4 || y1-y0 < 2 {
			continue
		}
		x0 = max(x0, bounds.Min.X+1)
		y0 = max(y0, bounds.Min.Y+1)
		x1 = min(x1, bounds.Max.X-1)
		y1 = min(y1, bounds.Max.Y-1)
		strokeRect(img, x0-1, y0-1, x1+1, y1+1, annoBox)

		label := strconv.Itoa(n.ID)
		badgeW := 7*len(label) + 9
		badgeH := 17
		bx := x0 - 1
		by := y0 - 1 - badgeH
		if by < bounds.Min.Y {
			by = y0 + 1
		}
		bx = clampInt(bx, bounds.Min.X, bounds.Max.X-badgeW)
		by = clampInt(by, bounds.Min.Y, bounds.Max.Y-badgeH)
		fillRect(img, bx, by, bx+badgeW, by+badgeH, annoBadge)
		drawTextMask(img, bx+4, by-1, label, 12, annoText)
		drawn = append(drawn, n)
	}
	return drawn
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
