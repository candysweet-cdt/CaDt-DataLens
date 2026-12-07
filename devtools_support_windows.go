//go:build windows && production && !devtools

package main

// devtools_support_windows.go：生产构建未带 devtools 标签时的 DevTools 支持标记。
//
// Wails v3 在 production && !devtools 下把 (*WebviewWindow).OpenDevTools()
// 编译成空操作（webview_window_windows_production.go），且窗口创建时
// PutAreDevToolsEnabled(false)——点了「开发者工具」按钮毫无反应也不报错。
// 这里用一个编译期常量让 OpenDevTools 在这种构建里直接返回明确错误，
// 前端 app-links 会把错误弹成状态栏提示。带 devtools 标签（或非 production
// 构建）的对应文件是 devtools_support_windows_dev.go，恒为 true。
const devToolsSupported = false
