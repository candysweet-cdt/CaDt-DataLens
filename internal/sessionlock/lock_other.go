//go:build !windows

package sessionlock

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"time"
)

// tryLockBudget 是 TryLockFile / TryLockFileShared 的竞态重试窗口（与 Windows 对齐）。
const tryLockBudget = 100 * time.Millisecond

type lockMode int

const (
	lockExclusive lockMode = iota
	lockShared
)

func LockFile(path string, timeout time.Duration) (*FileLock, error) {
	return lockFile(path, lockExclusive, timeout)
}

func LockFileShared(path string, timeout time.Duration) (*FileLock, error) {
	return lockFile(path, lockShared, timeout)
}

func TryLockFile(path string) (*FileLock, error) {
	return lockFile(path, lockExclusive, tryLockBudget)
}

func TryLockFileShared(path string) (*FileLock, error) {
	return lockFile(path, lockShared, tryLockBudget)
}

// lockFile 用 flock(2) 加锁；进程退出时内核自动释放。
func lockFile(path string, mode lockMode, timeout time.Duration) (*FileLock, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	fd := int(f.Fd())
	how := syscall.LOCK_EX
	if mode == lockShared {
		how = syscall.LOCK_SH
	}
	deadline := time.Now().Add(timeout)
	for {
		err = syscall.Flock(fd, how|syscall.LOCK_NB)
		if err == nil {
			return &FileLock{release: func() {
				_ = syscall.Flock(fd, syscall.LOCK_UN)
				_ = f.Close()
			}}, nil
		}
		if err != syscall.EWOULDBLOCK && err != syscall.EAGAIN {
			_ = f.Close()
			return nil, err
		}
		if !time.Now().Before(deadline) {
			_ = f.Close()
			return nil, fmt.Errorf("%w：等待会话写锁超时", ErrLocked)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// TryLockOpenFile uses the caller's existing descriptor, not its path. The
// caller must retain the file until Release and close it separately.
func TryLockOpenFile(f *os.File, exclusive bool) (*FileLock, error) {
	if f == nil {
		return nil, errors.New("缺少已打开的锁文件")
	}
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("锁对象不是常规文件")
	}
	mode := syscall.LOCK_SH
	if exclusive {
		mode = syscall.LOCK_EX
	}
	if err := syscall.Flock(int(f.Fd()), mode|syscall.LOCK_NB); err != nil {
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, ErrLocked
		}
		return nil, err
	}
	return &FileLock{release: func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN) }}, nil
}
