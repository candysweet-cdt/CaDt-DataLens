//go:build windows

package engine

// overlay_test.go：纯几何/绘制测试，不需要多显示器硬件。

import (
	"image"
	"testing"
)

func TestBorderStripsPerMonitor(t *testing.T) {
	monitors := []rect{
		{Left: 0, Top: 0, Right: 1920, Bottom: 1080},
		{Left: 1920, Top: 0, Right: 3840, Bottom: 1080},
	}
	strips := borderStripsFor(monitors, 3)
	if len(strips) != 8 {
		t.Fatalf("两台显示器应生成 8 条边框，得到 %d", len(strips))
	}
	if got, want := strips[0], (borderStripRect{x: 0, y: 0, w: 1920, h: 3}); got != want {
		t.Fatalf("显示器 1 上边框 = %+v，期望 %+v", got, want)
	}
	if got, want := strips[2], (borderStripRect{x: 0, y: 3, w: 3, h: 1074, vertical: true}); got != want {
		t.Fatalf("显示器 1 左边框 = %+v，期望 %+v", got, want)
	}
	if got, want := strips[4], (borderStripRect{x: 1920, y: 0, w: 1920, h: 3}); got != want {
		t.Fatalf("显示器 2 上边框 = %+v，期望 %+v", got, want)
	}
	if got, want := strips[7], (borderStripRect{x: 3837, y: 3, w: 3, h: 1074, vertical: true}); got != want {
		t.Fatalf("显示器 2 右边框 = %+v，期望 %+v", got, want)
	}
	if got := borderStripsFor([]rect{{Left: 0, Top: 0, Right: 4, Bottom: 4}}, 3); len(got) != 0 {
		t.Fatalf("过小的显示器应跳过，得到 %d 条", len(got))
	}
}

func TestAnnotateInteractiveOnly(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 120, 80))
	nodes := []Node{
		{ID: 1, Role: "button", Rect: Rect{X: 10, Y: 10, W: 40, H: 20}, Enabled: true},
		{ID: 2, Role: "pane", Rect: Rect{X: 0, Y: 0, W: 120, H: 80}, Enabled: true},
		{ID: 3, Role: "edit", Rect: Rect{X: 60, Y: 40, W: 40, H: 20}, Enabled: false},
	}
	if drawn := annotateNodes(img, nodes, 0, 0); drawn != 1 {
		t.Fatalf("只应标注 1 个可交互且启用的元素，得到 %d", drawn)
	}
	// 边框画在 rect 外一圈：x=9 或 y=9 上应出现非透明像素。
	if img.RGBAAt(9, 9).A == 0 && img.RGBAAt(11, 9).A == 0 && img.RGBAAt(9, 11).A == 0 {
		t.Fatalf("按钮周围没有画出编号框")
	}
}

func TestAnnotateOriginOffset(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 120, 80))
	nodes := []Node{
		{ID: 7, Role: "button", Rect: Rect{X: 110, Y: 110, W: 40, H: 20}, Enabled: true},
	}
	if drawn := annotateNodes(img, nodes, 100, 100); drawn != 1 {
		t.Fatalf("按窗口原点偏移后应标注 1 个元素，得到 %d", drawn)
	}
	if img.RGBAAt(9, 9).A == 0 && img.RGBAAt(11, 9).A == 0 {
		t.Fatalf("偏移后按钮周围没有画出编号框")
	}
}
