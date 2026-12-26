package winutil

// bubble.go：倒计时气泡的公共形状。实现按平台分文件——Windows 是一枚原生 Win32 小窗
// （bubble_windows.go），其它平台没有（bubble_other.go 的空桩）。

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
