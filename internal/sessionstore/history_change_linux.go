//go:build linux

package sessionstore

import (
	"fmt"
	"syscall"
)

func historyChangeStamp(stat *syscall.Stat_t) string {
	return fmt.Sprintf("%d/%d", stat.Ctim.Sec, stat.Ctim.Nsec)
}
