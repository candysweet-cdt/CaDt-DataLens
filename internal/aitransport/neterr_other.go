//go:build !windows

// neterr_other.go：非 Windows 平台的 socket 错误码（Windows 见 neterr_windows.go）。
package aitransport

import (
	"errors"
	"syscall"
)

func isSocketTimeout(err error) bool {
	return errors.Is(err, syscall.ETIMEDOUT)
}

// isConnRefused 报告错误链里是否是「连接被拒绝」。
func isConnRefused(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED)
}

// isConnReset 报告错误链里是否是连接被重置 / 管道断裂。
func isConnReset(err error) bool {
	return errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE) ||
		errors.Is(err, syscall.ECONNABORTED) || errors.Is(err, syscall.ENETRESET) || errors.Is(err, syscall.ENOTCONN)
}

func isNetworkDown(err error) bool {
	return errors.Is(err, syscall.ENETDOWN) || errors.Is(err, syscall.ENETUNREACH) || errors.Is(err, syscall.EHOSTUNREACH)
}
