//go:build windows && (!production || devtools)

package main

// devtools_support_windows_dev.go：DevTools 可用构建（非 production，或
// production+devtools）时的支持标记，恒为 true。对应不支持构建的文件是
// devtools_support_windows.go（production && !devtools），见其文件头注释。
const devToolsSupported = true
