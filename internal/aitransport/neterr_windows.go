//go:build windows

// neterr_windows.go：Windows 的 socket 错误是 WSA 码（10061 / 10054 …），Go 的
// syscall.ECONNREFUSED 在 Windows 上只是另编的占位常量（APPLICATION_ERROR + iota），
// errors.Is 判不出来——重试原因归类必须按 WSA 码比较，否则「连接被拒绝 / 连接被重置」
// 在 Windows 上永远落到「网络错误」兜底。
package aitransport

import (
	"errors"
	"syscall"

	"golang.org/x/sys/windows"
)

// WSAETIMEDOUT 与 Go 的 syscall.ETIMEDOUT 占位值不同，net.Error.Timeout 可能漏判。
func isSocketTimeout(err error) bool {
	return errors.Is(err, windows.WSAETIMEDOUT) || errors.Is(err, windows.ERROR_SEM_TIMEOUT) ||
		errors.Is(err, syscall.ETIMEDOUT)
}

// isConnRefused 报告错误链里是否是「连接被对端拒绝」。
func isConnRefused(err error) bool {
	return errors.Is(err, windows.WSAECONNREFUSED)
}

// isConnReset 报告错误链里是否是连接被重置 / 中止 / 管道断裂。
func isConnReset(err error) bool {
	return errors.Is(err, windows.WSAECONNRESET) || errors.Is(err, windows.WSAECONNABORTED) ||
		errors.Is(err, windows.WSAENETRESET) || errors.Is(err, windows.ERROR_BROKEN_PIPE) ||
		errors.Is(err, windows.ERROR_NETNAME_DELETED) || errors.Is(err, windows.ERROR_CONNECTION_ABORTED) ||
		errors.Is(err, windows.WSAEDISCON) || errors.Is(err, windows.WSAENOTCONN) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE)
}

func isNetworkDown(err error) bool {
	return errors.Is(err, windows.WSAENETDOWN) || errors.Is(err, windows.WSAENETUNREACH) ||
		errors.Is(err, windows.WSAEHOSTDOWN) || errors.Is(err, windows.WSAEHOSTUNREACH) ||
		errors.Is(err, windows.ERROR_NETWORK_UNREACHABLE) || errors.Is(err, windows.ERROR_HOST_UNREACHABLE)
}
