//go:build windows

package engine

// capture_scope.go：Snapshot 与 Screenshot 共用范围校验。
// 多屏逐块取像，未选中的屏幕不读像素，拼图空隙保持透明。

import (
	"fmt"
	"image"
	"image/draw"
)

type captureScope struct {
	bounds image.Rectangle
	parts  []image.Rectangle
}

func pixels(r rect) image.Rectangle {
	return image.Rect(int(r.Left), int(r.Top), int(r.Right), int(r.Bottom))
}

func capturePlan(args map[string]any, desktop rect, screens []displayJSON) (captureScope, error) {
	var plan captureScope
	all := pixels(desktop)
	region, has, err := listArg(args, "region")
	if err != nil || (args["region"] != nil && len(region) != 4) {
		return plan, fmt.Errorf("region 必须为四个整数")
	}
	if has {
		var v [4]int
		for i, item := range region {
			n, ok := toInt(item)
			if !ok {
				return plan, fmt.Errorf("region 必须为四个整数")
			}
			v[i] = n
		}
		box := image.Rectangle{Min: image.Pt(v[0], v[1]), Max: image.Pt(v[2], v[3])}
		if box.Empty() || !box.In(all) {
			return plan, fmt.Errorf("region 为空或超出虚拟桌面")
		}
		return captureScope{box, []image.Rectangle{box}}, nil
	}
	ids, has, err := listArg(args, "display")
	if err != nil || has && len(ids) == 0 {
		return plan, fmt.Errorf("display 需要非空索引数组")
	}
	if !has {
		return plan, nil
	}
	seen := map[int]bool{}
	for _, v := range ids {
		id, ok := toInt(v)
		if !ok || seen[id] {
			return plan, fmt.Errorf("display 索引无效或重复")
		}
		for _, d := range screens {
			if d.Index != id {
				continue
			}
			b := d.Bounds
			box := pixels(rect{b.Left, b.Top, b.Right, b.Bottom})
			plan.bounds = plan.bounds.Union(box)
			plan.parts = append(plan.parts, box)
			seen[id] = true
		}
		if !seen[id] {
			return plan, fmt.Errorf("未找到显示器 %d", id)
		}
	}
	return plan, nil
}

func scopeFor(args map[string]any) (captureScope, error) {
	var screens []displayJSON
	if args["display"] != nil && args["region"] == nil {
		screens = displays()
	}
	return capturePlan(args, virtualScreen(), screens)
}

func (p captureScope) filter(nodes []Node) []Node {
	if len(p.parts) == 0 {
		return nodes
	}
	out := make([]Node, 0, len(nodes))
	for _, n := range nodes {
		x, y := n.Rect.Center()
		for _, box := range p.parts {
			if image.Pt(int(x), int(y)).In(box) {
				out = append(out, n)
				break
			}
		}
	}
	return out
}

func (p captureScope) capture(hwnd uintptr) (*image.RGBA, rect, error) {
	resume := suspendControlOverlay()
	defer resume()
	if len(p.parts) == 0 {
		if hwnd != 0 {
			return captureWindowRect(hwnd)
		}
		return captureScreenRect()
	}
	b := p.bounds
	origin := rect{int32(b.Min.X), int32(b.Min.Y), int32(b.Max.X), int32(b.Max.Y)}
	var window *image.RGBA
	var wr rect
	if hwnd != 0 {
		var err error
		window, wr, err = captureWindowRect(hwnd)
		if err != nil {
			return nil, origin, err
		}
	}
	if hwnd == 0 && len(p.parts) == 1 {
		img, err := captureRect(origin)
		return img, origin, err
	}
	out := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	for _, part := range p.parts {
		if window != nil {
			area := part.Intersect(pixels(wr))
			draw.Draw(out, area.Sub(b.Min), window, area.Min.Sub(pixels(wr).Min), draw.Src)
			continue
		}
		img, err := captureRect(rect{int32(part.Min.X), int32(part.Min.Y), int32(part.Max.X), int32(part.Max.Y)})
		if err != nil {
			return nil, origin, err
		}
		draw.Draw(out, part.Sub(b.Min), img, image.Point{}, draw.Src)
	}
	return out, origin, nil
}
