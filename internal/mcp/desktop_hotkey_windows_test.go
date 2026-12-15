//go:build windows

package mcp

import "testing"

func TestDesktopHotkeyHookLifecycle(t *testing.T) {
	fired := 0
	stop, err := StartDesktopHotkey(func() { fired++ })
	if err != nil {
		t.Fatalf("安装急停键盘钩子失败：%v", err)
	}
	if _, err := StartDesktopHotkey(func() {}); err == nil {
		t.Fatal("同一进程不应允许重复安装急停监听")
	}
	stop()
	stop() // 幂等
	if fired != 0 {
		t.Fatal("没有按键不应触发急停")
	}
	// 卸载后可重新安装（每次控制会话一份监听）
	stop2, err := StartDesktopHotkey(func() {})
	if err != nil {
		t.Fatalf("重新安装急停键盘钩子失败：%v", err)
	}
	stop2()
}
