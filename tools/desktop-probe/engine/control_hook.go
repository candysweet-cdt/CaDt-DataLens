//go:build windows

package engine

// control_hook.go：输入动作到控制反馈层的点击涟漪通道。

import "sync/atomic"

var controlClickHook atomic.Value // func(x, y int32)

func fireControlClick(x, y int32) {
	if bridge := hostOverlay.Load(); bridge != nil {
		bridge.send("click", x, y, 0)
		return
	}
	if fn, ok := controlClickHook.Load().(func(int32, int32)); ok && fn != nil {
		fn(x, y)
	}
}
