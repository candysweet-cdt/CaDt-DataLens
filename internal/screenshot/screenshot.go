// Package screenshot 应用窗口截图（Windows 下 BitBlt + PNG data URL）。
package screenshot

import "context"

// Deps 是宿主注入的引擎依赖（2026-12-01 deps 契约）。
type Deps struct {
	// ParentForCall 返回绑定调用方窗口的原生句柄（根壳用 callerWindow+NativeWindow）。
	// 截图目标归属发起调用的窗口——不再按 Z 序猜「当前主窗口」。
	ParentForCall func(ctx context.Context) uintptr
	// FindParent 是兜底（根 platform_windows.go 的 findWailsWindow）：
	// 拿不到调用方窗口时使用（测试 / 非绑定路径）。
	FindParent func() uintptr
}

// Capturer 截图引擎（无状态）。
type Capturer struct {
	deps Deps
}

// NewCapturer 构造截图引擎。
func NewCapturer(deps Deps) *Capturer { return &Capturer{deps: deps} }

// ParentForCall 返回绑定调用方窗口的原生句柄（main 用 callerWindow+NativeWindow）。
// 截图目标归属发起调用的窗口——不再按 Z 序猜「当前主窗口」。
var ParentForCall func(ctx context.Context) uintptr

// parentForCall 解析截图目标：优先调用方窗口，拿不到（测试/非绑定路径）回退
// FindParent；都没有时返回 0，由平台实现决定是否降级为整屏截图。
func (c *Capturer) parentForCall(ctx context.Context) uintptr {
	if c.deps.ParentForCall != nil {
		if h := c.deps.ParentForCall(ctx); h != 0 {
			return h
		}
	}
	if c.deps.FindParent != nil {
		return c.deps.FindParent()
	}
	return 0
}
