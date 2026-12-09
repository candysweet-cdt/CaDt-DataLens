//go:build windows

// process_windows.go：进程存活探针（Windows），与 crashrecovery 同口径。
package sessionstore

import (
	"time"

	"golang.org/x/sys/windows"
)

// processAlive 判断 PID 对应的进程是否真的还在运行，并与 owner 记录的启动时刻
// 比对（防 PID 被复用后误判存活）。startedAtMs ≤ 0 时只信存活本身。
//
// 不能只用 OpenProcess 判定：进程退出后内核对象被 WER / 父进程 / 调试器持有期间，
// OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) 照样成功，会把已死的进程误判为
// 存活，导致死租约永远回收不掉。GetExitCodeProcess 对已退出进程返回真实退出码
// （≠ STILL_ACTIVE 259），据此排除。
func processAlive(pid int, startedAtMs int64) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)

	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil || code != 259 /* STILL_ACTIVE */ {
		return false
	}
	if startedAtMs <= 0 {
		return true
	}
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(h, &creation, &exit, &kernel, &user); err != nil {
		return true // 活着但拿不到创建时间：退化为只信存活
	}
	createdMs := creation.Nanoseconds() / int64(time.Millisecond)
	// 允许 2 秒时钟抖动：owner 的 StartedAt 是进程内 time.Now().UnixMilli()，
	// 与内核创建时间同源但采样点不同。
	diff := createdMs - startedAtMs
	if diff < 0 {
		diff = -diff
	}
	return diff <= 2000
}
