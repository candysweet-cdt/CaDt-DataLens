// process_windows.go：进程存活探针（Windows）。
package crashrecovery

import (
	"time"

	"golang.org/x/sys/windows"
)

// processAlive 判断 PID 对应的进程是否真的还在运行，并返回其创建时间。
//
// 不能只用 OpenProcess 判定：进程退出后内核对象被 WER / 父进程 / 调试器持有期间，
// OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) 照样成功，会把已死的会话误判为
// 「另一实例还活着」，导致崩溃自愈永久跳过（2026-11-30 事故：旧标记滞留多日）。
// GetExitCodeProcess 对已退出进程返回真实退出码（≠ STILL_ACTIVE 259），据此排除；
// 创建时间交给上层比对 StartedAt，防止 PID 被复用后再次误判。
func processAlive(pid int) (bool, time.Time) {
	if pid <= 0 {
		return false, time.Time{}
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false, time.Time{}
	}
	defer windows.CloseHandle(h)

	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil || code != 259 /* STILL_ACTIVE */ {
		return false, time.Time{}
	}
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(h, &creation, &exit, &kernel, &user); err != nil {
		return true, time.Time{} // 活着但拿不到创建时间：上层退化为只信存活
	}
	return true, time.Unix(0, creation.Nanoseconds())
}
