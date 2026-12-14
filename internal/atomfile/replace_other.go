//go:build !windows

package atomfile

import "os"

// Replace 同目录 os.Rename 在 POSIX 上即原子替换。
func Replace(tmp, dst string) error {
	return os.Rename(tmp, dst)
}

// 同目录 hard link 会原子拒绝同名目标；不支持时宁可失败，也不退回会覆盖的 rename。
func installNew(tmp, dst string) error {
	if err := os.Link(tmp, dst); err != nil {
		return err
	}
	return os.Remove(tmp)
}
