//go:build !windows

package mcp

import "errors"

// StartDesktopHotkey 仅在 Windows 提供（内置桌面执行器也只支持 Windows）。
func StartDesktopHotkey(onStop func()) (func(), error) {
	return nil, errors.New("桌面控制急停热键仅在 Windows 可用")
}
