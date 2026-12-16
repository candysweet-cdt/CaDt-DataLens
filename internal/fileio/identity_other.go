//go:build !windows

package fileio

import (
	"fmt"
	"os"
	"syscall"
)

func fileIdentity(_ *os.File, info os.FileInfo) (string, bool, error) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", false, fmt.Errorf("无法确认文件身份")
	}
	return fmt.Sprintf("%x:%x", st.Dev, st.Ino), st.Nlink == 1, nil
}

// This handle protects identity, not concurrent POSIX writes.
func holdOriginal(path string) (*os.File, error) { return os.Open(path) }
