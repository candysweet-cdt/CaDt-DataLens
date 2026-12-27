// Package workspacemark：进程级「这个工作区本轮已经打开过 / 软件启动钩子本进程跑过没有」账本。
//
// 为什么必须在 Go 侧：同一工作区在一次运行内有些重活只该跑一次（open 钩子、首次
// git status、首次 wipe-guard 指纹基线）；软件启动钩子（app-start）同理，多窗口下
// 也只能跑一次。放在前端 Map 里等于每个窗口各记一份——harness / 多窗口下同一工作区
// 被两个窗口打开、或两个主窗口先后启动，重活就会各跑一遍。
//
// 工作区键按 pathkey.Fold 折平再去掉尾斜杠（D:\ws 与 d:/ws/ 视为同一个），与前端
// sessionPathKey 同口径；app-start 用独立的进程级布尔（不占工作区键，不与真实目录撞名）。
// 这里不 import windowreg：只要一个字符级折叠函数，不必拖进整个窗口注册表。
package workspacemark

import (
	"strings"
	"sync"

	"datalens/internal/pathkey"
)

var (
	mu         sync.Mutex
	opened     = map[string]bool{}
	appStarted bool
)

// MarkOpened 首次见到该工作区返回 true（调用方据此跑重活），之后再见到返回 false。
// dir 为空时返回 false（没有工作区，没有重活可跑）。
func MarkOpened(dir string) bool {
	key := strings.TrimRight(pathkey.Fold(strings.TrimSpace(dir)), "/")
	if key == "" {
		return false
	}
	mu.Lock()
	defer mu.Unlock()
	if opened[key] {
		return false
	}
	opened[key] = true
	return true
}

// MarkAppStart 首次在本进程调用返回 true（软件启动钩子该跑一次），之后再调用返回 false。
// 与工作区无关：同一进程开第二个主窗口、或页面刷新都不会再跑。
func MarkAppStart() bool {
	mu.Lock()
	defer mu.Unlock()
	if appStarted {
		return false
	}
	appStarted = true
	return true
}

// Reset 清空账本（含 app-start 标记）。只给测试用；刻意不暴露成绑定——「手动刷新要不要重跑重活」是
// 交互决策，等真有人需要再加，别提前开一个能让前端把重活全量重放的入口。
func Reset() {
	mu.Lock()
	opened = map[string]bool{}
	appStarted = false
	mu.Unlock()
}
