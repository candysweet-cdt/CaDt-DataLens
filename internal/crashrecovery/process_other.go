//go:build !windows

// process_other.go：进程存活探针的非 Windows 桩（交叉编译必须能编）。
package crashrecovery

import (
	"os"
	"syscall"
	"time"
)

// processAlive unix 用信号 0 探活；当前产品只在 Windows 发布，此桩只为跨平台编译通过。
// 创建时间留空，上层据此退化为「只信存活」判定。
func processAlive(pid int) (bool, time.Time) {
	if pid <= 0 {
		return false, time.Time{}
	}
	p, err := os.FindProcess(pid)
	if err != nil {
		return false, time.Time{}
	}
	if p.Signal(syscall.Signal(0)) != nil {
		return false, time.Time{}
	}
	return true, time.Time{}
}
