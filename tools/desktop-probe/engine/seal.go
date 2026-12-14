//go:build windows

package engine

// seal.go：单测进程的输入封存。
// 引擎的工具函数在零值 probeServer 上也能一路走到发送阶段——一条用例只要带了合法参数，
// 按键就会打进开发者眼前的真实窗口（2026-12-14：after=changes 的用例径直跑到了 Shortcut 分发）。
// TestMain 置位之后，键鼠输入、剪贴板写入、启动应用一律失败；只读的 UIA 遍历不受影响。
// 内置 Worker 与独立探针不置位。

import (
	"errors"
	"sync/atomic"
)

var inputSealed atomic.Bool

var errSealed = errors.New("输入已封存：测试进程不向桌面发送键鼠输入、不写剪贴板、不启动应用")

func sealInput() { inputSealed.Store(true) }

func sealed() error {
	if inputSealed.Load() {
		return errSealed
	}
	return nil
}
