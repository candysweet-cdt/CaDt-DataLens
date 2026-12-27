package winutil

// bubble.go：倒计时气泡的公共形状与摆位换算（不依赖平台，宿主挑落点时也用它）。
// 显示实现按平台分文件——Windows 是一枚原生 Win32 小窗（bubble_windows.go），其它平台没有
// （bubble_other.go 的空桩）。平台无关的调用方（根壳）只认这个文件里的名字。

import "math"

// CountdownOptions 是 ShowCountdown 的入参。
type CountdownOptions struct {
	// X, Y 是气泡中心的虚拟桌面坐标（物理像素）。
	X, Y int
	// Scale 是所在屏的缩放比（96 dpi = 1）：气泡与字都按它等比放大。
	Scale float64
	// Seconds 是倒计时秒数（小于 1 按 1 算）。
	Seconds int
	// Caption 是数字下方的一行小字（空 = 不画）。
	Caption string
	// OnEnd 数到 0、气泡已从屏幕上收起之后调用（在气泡的窗口线程上，耗时的事自己另起 goroutine）。
	OnEnd func()
	// OnCancel 气泡被点了一下、已收起之后调用（同上）。
	OnCancel func()
}

// Bubble 是一枚正在屏幕上的倒计时气泡。Close 之后不可以再用；重复 Close 无害。
// hwnd 为 0 只出现在没有气泡的平台上。
type Bubble struct {
	hwnd uintptr
}

const (
	// bubbleDIP 是气泡的基准直径（96 dpi 下的逻辑像素）。
	bubbleDIP = 116
	// bubbleEdgeDIP 是气泡贴着屏边摆时离屏边的留白（逻辑像素）。
	bubbleEdgeDIP = 16
)

// bubbleScale 归一缩放比（没给、或离谱的按 1 算）。
func bubbleScale(scale float64) float64 {
	if scale <= 0 || math.IsNaN(scale) || scale > 8 {
		return 1
	}
	return scale
}

// BubbleEdgeInset 给出气泡贴着屏边摆时，气泡中心离屏边的距离（物理像素）：半个气泡 + 一圈留白。
func BubbleEdgeInset(scale float64) int {
	return int(math.Round((bubbleDIP/2 + bubbleEdgeDIP) * bubbleScale(scale)))
}

// bubbleRect 给出气泡的左上角与边长：中心落在 (cx, cy)，边长按缩放比取整。
func bubbleRect(cx, cy int, scale float64) (x, y, size int) {
	size = int(math.Round(bubbleDIP * bubbleScale(scale)))
	return cx - size/2, cy - size/2, size
}
