//go:build !windows

package isolation

import (
	"fmt"
	"io/fs"
	"os"
	"syscall"
)

const canRetireOriginal = false

func unsafeEntry(fi fs.FileInfo) bool { return fi.Mode()&fs.ModeSymlink != 0 }
func localVolume(string) bool         { return true }
func singleLink(f *os.File) bool {
	fi, e := f.Stat()
	if e != nil {
		return false
	}
	v, ok := fi.Sys().(*syscall.Stat_t)
	return ok && v.Nlink == 1
}

// An advisory POSIX lock cannot exclude uncooperative writers. Do not
// retire an existing file without a tested file-identity pin on this OS.
func pinOriginal(root *os.Root, rel string) (*os.File, error) {
	if _, err := root.Lstat(rel); err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("该平台尚不能排除并发写入，不替换或删除已有文件")
}

func identity(r *os.Root) (string, error) {
	a, e := r.Stat(".")
	if e != nil {
		return "", e
	}
	v, ok := a.Sys().(*syscall.Stat_t)
	if !ok {
		return "", fmt.Errorf("无法确认目录身份")
	}
	return fmt.Sprintf("%v:%v", v.Dev, v.Ino), nil
}
