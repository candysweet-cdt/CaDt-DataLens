//go:build !windows && !linux

package sessionstore

import "syscall"

// No verified change-time contract here: use only exact cache hits or rebuild.
func historyChangeStamp(_ *syscall.Stat_t) string { return "" }
