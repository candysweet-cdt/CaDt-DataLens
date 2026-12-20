// monitors.go：显示器清单的纯几何与对账（无 build tag，可单测）。
// 全链路用虚拟桌面物理像素坐标：副屏在主屏左侧 / 上方时原点为负，这里不做任何翻转或钳制，
// 钳制只发生在「把结果限定到某一块屏」的那一刻（ClampRect）。
package screencap

import "sort"

// Monitor 是一块活动显示器。
type Monitor struct {
	// Index 是展示序（主屏优先，其余左→右、上→下），由 SortMonitors 赋值。
	Index int
	// Device 是显示器设备名（\\.\DISPLAYn），跨会话识别「同一块屏」的稳定身份。
	Device  string
	X       int
	Y       int
	Width   int
	Height  int
	Primary bool
	// Scale 是有效缩放比（96 dpi = 1）；遮罩窗的 devicePixelRatio 应与它一致。
	Scale float64
}

// Contains 报告点是否落在矩形内（左闭右开）。
func (r Rect) Contains(x, y int) bool {
	return x >= r.X && x < r.X+r.Width && y >= r.Y && y < r.Y+r.Height
}

// Empty 报告矩形是否没有面积。
func (r Rect) Empty() bool { return r.Width <= 0 || r.Height <= 0 }

// RectOf 给出显示器在虚拟桌面里的矩形。
func (m Monitor) RectOf() Rect { return Rect{X: m.X, Y: m.Y, Width: m.Width, Height: m.Height} }

// SortMonitors 给显示器编稳定的展示序：主屏优先，其余按左→右、上→下。
func SortMonitors(ms []Monitor) {
	sort.SliceStable(ms, func(i, j int) bool {
		if ms[i].Primary != ms[j].Primary {
			return ms[i].Primary
		}
		if ms[i].X != ms[j].X {
			return ms[i].X < ms[j].X
		}
		return ms[i].Y < ms[j].Y
	})
	for i := range ms {
		ms[i].Index = i
	}
}

// MonitorAt 给出点所在的显示器；不在任何屏上（多屏 L 形排布的死区）时 idx = -1。
func MonitorAt(ms []Monitor, x, y int) (m Monitor, idx int) {
	for i := range ms {
		if ms[i].RectOf().Contains(x, y) {
			return ms[i], i
		}
	}
	return Monitor{}, -1
}

// LocalPoint 把虚拟桌面坐标点换算成某块显示器本地的物理像素坐标。
func LocalPoint(m Monitor, x, y int) (int, int) { return x - m.X, y - m.Y }

// ClampRect 把 r 钳制到 bounds 之内；完全没有交集时 ok = false。
// 自动识别到的窗口矩形（最大化的窗口带一圈看不见的边框、横跨两屏的窗口）都靠它收进本屏。
func ClampRect(r, bounds Rect) (Rect, bool) {
	left, top := max(r.X, bounds.X), max(r.Y, bounds.Y)
	right, bottom := min(r.X+r.Width, bounds.X+bounds.Width), min(r.Y+r.Height, bounds.Y+bounds.Height)
	if right <= left || bottom <= top {
		return Rect{}, false
	}
	return Rect{X: left, Y: top, Width: right - left, Height: bottom - top}, true
}

// reconcile 对账花名册与显示器清单：没有窗口的显示器要建窗，显示器已消失的窗口要销毁；
// 对得上的条目刷新成显示器当前的几何——保活期间改分辨率 / 缩放比 / 排列时设备名不变，
// 贴屏与选焦点屏都要用新值，不能停在首建那一轮。
// 保活的遮罩窗在两次截图之间可能遇到拔线 / 换屏，这里是唯一的对账点。
func reconcile(roster []*overlay, monitors []Monitor) (create []Monitor, destroy []string) {
	for _, ov := range roster {
		found := false
		for _, m := range monitors {
			if m.Device == ov.Device {
				ov.Monitor = m
				found = true
			}
		}
		if !found {
			destroy = append(destroy, ov.Name)
		}
	}
	for _, m := range monitors {
		found := false
		for _, ov := range roster {
			found = found || ov.Device == m.Device
		}
		if !found {
			create = append(create, m)
		}
	}
	return create, destroy
}
