//go:build !windows

package sessionstore

import (
	"fmt"
	"os"
	"syscall"
)

func historyIdentity(_ *os.File, info os.FileInfo) (string, string, error) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", "", errorHistoryChanged
	}
	return fmt.Sprintf("%x/%x", stat.Dev, stat.Ino), historyChangeStamp(stat), nil
}

func openHistoryFile(path string) (*os.File, error) { return os.Open(path) }
