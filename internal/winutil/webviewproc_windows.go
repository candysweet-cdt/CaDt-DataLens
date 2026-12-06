//go:build windows

package winutil

// webviewproc_windows.go：WebView2 进程组的「按身份核验」枚举与终止。
//
// WebView2 的进程由运行时拉起，不在任何 exec.Cmd 手里，也没有 Job Object 收口，所以
// executil.KillProcessTree 那一套用不上。能当作身份的只有命令行：一个实例的全部进程
// （browser / gpu / renderer / network / storage / crashpad）命令行里都带
// --user-data-dir=<profile>\EBWebView（143 运行时实测，含 crashpad-handler）。
//
// 两条纪律：
//   - 核验与终止必须走**同一个句柄**。先按 PID 查身份、再另开句柄去终止，中间 PID 可能
//     被复用，杀到的就是别人的进程（最坏是应用自己的主 WebView2）。
//   - 核验不过一律不杀。宁可让调用方占着名额，也不冒误杀的险。
// 对应 Windows 实现在本文件，非 Windows 桩在 webviewproc_other.go。

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// WebView2ImageName 是 WebView2 运行时的镜像名（身份核验用，大小写不敏感）。
const WebView2ImageName = "msedgewebview2.exe"

// ErrNotWebView2 是「句柄指向的进程不是本 profile 的 WebView2 进程」：PID 已被复用，
// 或者调用方传错了 profile 目录。
var ErrNotWebView2 = errors.New("进程身份核验不过，未终止")

// WebView2Process 是一个命令行归属某个 profile 的 WebView2 进程。
type WebView2Process struct {
	PID       uint32
	ParentPID uint32
	// Kind 取命令行里的 --type=（renderer / gpu-process / utility / crashpad-handler …）；
	// 没有该参数的是浏览器主进程，记为 browser。
	Kind string
}

var (
	ntdll                     = windows.NewLazySystemDLL("ntdll.dll")
	procNtQueryInformation    = ntdll.NewProc("NtQueryInformationProcess")
	errCommandLineUnavailable = errors.New("读不到进程命令行")
)

// ntUnicodeString 镜像 NT 的 UNICODE_STRING（x/sys/windows 没有导出它）。
type ntUnicodeString struct {
	Length, MaximumLength uint16
	Buffer                *uint16
}

// processCommandLine 经已打开的句柄读进程命令行。
// 用 NtQueryInformationProcess(ProcessCommandLineInformation) 而不是 WMI / NtQuerySystemInformation：
// 前者要起子进程，后者一次性读全系统；经句柄读还有一层保证——读到的就是**这个句柄**指向的进程。
func processCommandLine(h windows.Handle) (string, error) {
	var size uint32
	// 第一次调用只为拿长度：返回「缓冲区太短」类状态码，不当作错误
	_, _, _ = procNtQueryInformation.Call(uintptr(h), uintptr(windows.ProcessCommandLineInformation), 0, 0, uintptr(unsafe.Pointer(&size)))
	if size == 0 {
		return "", errCommandLineUnavailable
	}
	buf := make([]byte, size+64)
	r, _, _ := procNtQueryInformation.Call(uintptr(h), uintptr(windows.ProcessCommandLineInformation),
		uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), uintptr(unsafe.Pointer(&size)))
	if int32(r) < 0 {
		return "", fmt.Errorf("NtQueryInformationProcess 0x%08x", uint32(r))
	}
	us := (*ntUnicodeString)(unsafe.Pointer(&buf[0]))
	n := int(us.Length) / 2
	if n <= 0 || us.Buffer == nil {
		return "", errCommandLineUnavailable
	}
	return windows.UTF16ToString(unsafe.Slice(us.Buffer, n)), nil
}

// webview2UserDataDir 从命令行里取 --user-data-dir= 的值。三种形态都要认：
//   - 不带引号：--user-data-dir=C:\Users\admin\...（值里没有空格）
//   - 只给值加引号：--user-data-dir="C:\Users\John Smith\..."
//   - 整个参数加引号："--user-data-dir=C:\Users\John Smith\..."（Chromium 给子进程传参时，值里有空格就这样写）
//
// 认不出第三种的话，用户名带空格的机器上只有浏览器主进程匹配得到，子进程全部漏数：
// 「进程组归零」只看主进程，硬杀也只杀主进程。
func webview2UserDataDir(cmd string) (string, bool) {
	const flag = "--user-data-dir="
	i := strings.Index(strings.ToLower(cmd), flag)
	if i < 0 {
		return "", false
	}
	rest := cmd[i+len(flag):]
	if i > 0 && cmd[i-1] == '"' {
		// 整个参数被引号包住：取到配对的引号为止
		if j := strings.IndexByte(rest, '"'); j >= 0 {
			return rest[:j], true
		}
		return "", false
	}
	if strings.HasPrefix(rest, `"`) {
		if j := strings.Index(rest[1:], `"`); j >= 0 {
			return rest[1 : 1+j], true
		}
		return "", false
	}
	if j := strings.IndexAny(rest, " \t"); j >= 0 {
		rest = rest[:j]
	}
	return rest, true
}

// webview2ProfileOK 是对外入口的硬护栏：profileDir 必须是「某一个实例的目录」——绝对路径，自己不是
// 盘符根，父目录也不是盘符根。不设防的话，将来有人把 BrowserSessions 根目录传进来，
// 全部可见标签的进程都会被当成目标（匹配口径是「等于它或是它的直接子目录」）。
func webview2ProfileOK(profileDir string) bool {
	if profileDir == "" || !filepath.IsAbs(profileDir) {
		return false
	}
	clean := filepath.Clean(profileDir)
	parent := filepath.Dir(clean)
	return clean != parent && parent != filepath.Dir(parent)
}

// webview2BelongsTo 报告一条命令行是否归属 profileDir：--user-data-dir 等于 profileDir，
// 或是它的直接子目录（WebView2 会在传入的目录下再建一层 EBWebView）。
func webview2BelongsTo(cmd, profileDir string) bool {
	dir, ok := webview2UserDataDir(cmd)
	if !ok {
		return false
	}
	dir = filepath.Clean(dir)
	want := filepath.Clean(profileDir)
	return strings.EqualFold(dir, want) || strings.EqualFold(filepath.Dir(dir), want)
}

func webview2Kind(cmd string) string {
	for _, f := range strings.Fields(cmd) {
		if strings.HasPrefix(f, "--type=") {
			return strings.TrimPrefix(f, "--type=")
		}
	}
	return "browser"
}

// WebView2ProcessesByProfile 列出命令行归属 profileDir 的全部 WebView2 进程。
// 只读元信息，不终止任何东西；判断「进程组是否已经归零」用它。
// profileDir 不过硬护栏（webview2ProfileOK）时一律返回空：宁可不数，也不能把别的实例算进来。
func WebView2ProcessesByProfile(profileDir string) []WebView2Process {
	if !webview2ProfileOK(profileDir) {
		return nil
	}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snap)
	var pe windows.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	out := []WebView2Process{}
	err = windows.Process32First(snap, &pe)
	for err == nil {
		pid, ppid, image := pe.ProcessID, pe.ParentProcessID, windows.UTF16ToString(pe.ExeFile[:])
		// 先看镜像名再看命令行：不是 WebView2 的进程不开句柄
		if strings.EqualFold(image, WebView2ImageName) {
			if h, oerr := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid); oerr == nil {
				cmd, _ := processCommandLine(h)
				windows.CloseHandle(h)
				if webview2BelongsTo(cmd, profileDir) {
					out = append(out, WebView2Process{PID: pid, ParentPID: ppid, Kind: webview2Kind(cmd)})
				}
			}
		}
		err = windows.Process32Next(snap, &pe)
	}
	return out
}

// TerminateWebView2Verified 终止一个进程，前提是它经句柄核验确为本 profile 的 WebView2 进程。
// 核验不过返回 ErrNotWebView2 且不做任何终止。进程本来就在退出时也返回 nil（没下终止指令）。
func TerminateWebView2Verified(pid uint32, profileDir string) error {
	_, err := terminateWebView2(pid, profileDir)
	return err
}

// terminateWebView2 是 TerminateWebView2Verified 的本体，另报「是否真的下了终止指令」：
// 进程本来就在退出时没下指令，统计「终止了几个」时不该把它算进去。
func terminateWebView2(pid uint32, profileDir string) (bool, error) {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		// 进程正在退出时带 TERMINATE 的句柄可能打不开（拒绝访问）：它马上就没了，按已终止处理。
		// 其它打开失败（含 PID 不存在）照常报错——调用方传错了 PID 要能看出来。
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) && webview2WaitExited(pid, time.Second) {
			return false, nil
		}
		return false, err
	}
	defer windows.CloseHandle(h)
	buf := make([]uint16, windows.MAX_PATH)
	n := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &n); err != nil {
		// 进程正在退出时读不到镜像名（拒绝访问）：什么都没终止，等它自己退出即可，不算核验失败
		if webview2WaitExited(pid, time.Second) {
			return false, nil
		}
		return false, fmt.Errorf("QueryFullProcessImageName: %w", err)
	}
	if !strings.EqualFold(filepath.Base(windows.UTF16ToString(buf[:n])), WebView2ImageName) {
		return false, fmt.Errorf("%w：镜像名 %s", ErrNotWebView2, windows.UTF16ToString(buf[:n]))
	}
	cmd, err := processCommandLine(h)
	if err != nil || !webview2BelongsTo(cmd, profileDir) {
		return false, fmt.Errorf("%w：命令行不属于 %s", ErrNotWebView2, profileDir)
	}
	if err := windows.TerminateProcess(h, 1); err != nil {
		// 进程已经退出时 TerminateProcess 报「拒绝访问」之类，按已终止处理
		if st, e2 := windows.WaitForSingleObject(h, 0); e2 == nil && st == windows.WAIT_OBJECT_0 {
			return false, nil
		}
		return false, err
	}
	_, _ = windows.WaitForSingleObject(h, 3000)
	return true, nil
}

// webview2ProcessExited 报告 pid 是否已经退出。known=false 表示无从判断（打不开句柄）。
func webview2ProcessExited(pid uint32) (exited bool, known bool) {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return errors.Is(err, windows.ERROR_INVALID_PARAMETER), errors.Is(err, windows.ERROR_INVALID_PARAMETER)
	}
	defer windows.CloseHandle(h)
	st, err := windows.WaitForSingleObject(h, 0)
	if err != nil {
		return false, false
	}
	return st == windows.WAIT_OBJECT_0, true
}

// webview2WaitExited 等 pid 退出（上限 timeout）；等到了返回 true。
func webview2WaitExited(pid uint32, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		if exited, known := webview2ProcessExited(pid); known && exited {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TerminateWebView2GroupByProfile 核验并终止命令行归属 profileDir 的全部 WebView2 进程，
// 返回终止数与核验失败数（失败的不杀）。先杀主进程：主进程活着时杀子进程会被它当成
// 崩溃并立刻拉起新的，进程数永远归不了零。
//
// 它不保证进程组归零（核验不过的会留下），调用方必须用 WebView2ProcessesByProfile 复核。
// profileDir 不过硬护栏时什么都不做并报错。
func TerminateWebView2GroupByProfile(profileDir string) (killed int, skipped int, err error) {
	if !webview2ProfileOK(profileDir) {
		return 0, 0, fmt.Errorf("profile 目录不是单个实例的目录，拒绝按它终止进程：%q", profileDir)
	}
	procs := WebView2ProcessesByProfile(profileDir)
	order := make([]WebView2Process, 0, len(procs))
	for _, p := range procs {
		if p.Kind == "browser" {
			order = append(order, p)
		}
	}
	for _, p := range procs {
		if p.Kind != "browser" {
			order = append(order, p)
		}
	}
	var firstErr error
	for _, p := range order {
		done, e := terminateWebView2(p.PID, profileDir)
		if e != nil {
			if errors.Is(e, windows.ERROR_INVALID_PARAMETER) {
				continue // 进程已不存在
			}
			skipped++
			if firstErr == nil {
				firstErr = e
			}
			continue
		}
		if done {
			killed++
		}
	}
	return killed, skipped, firstErr
}
