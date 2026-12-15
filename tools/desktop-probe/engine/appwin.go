//go:build windows

package engine

// appwin.go：App 工具 —— 启动程序、切换与调整窗口。

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	shell32 = windows.NewLazySystemDLL("shell32.dll")

	procShellExecuteW       = shell32.NewProc("ShellExecuteW")
	procSetWindowPos        = user32.NewProc("SetWindowPos")
	procIsIconic            = user32.NewProc("IsIconic")
	procSetForegroundWindow = user32.NewProc("SetForegroundWindow")
	procBringWindowToTop    = user32.NewProc("BringWindowToTop")
	procAttachThreadInput   = user32.NewProc("AttachThreadInput")
	procGetCurrentThreadId  = kernel32.NewProc("GetCurrentThreadId")
)

const (
	swRestore     = 9
	swpNoZOrder   = 0x0004
	swpNoActivate = 0x0010
	// CreateProcess 标志：CREATE_BREAKAWAY_FROM_JOB 让子进程脱离宿主给 Worker 的
	// KILL_ON_JOB_CLOSE Job（需要 Job 设了 JOB_OBJECT_LIMIT_BREAKAWAY_OK）。
	createBreakawayFromJob = 0x01000000
	createNoWindow         = 0x08000000
)

func windowTitle(hwnd uintptr) string {
	n, _, _ := procGetWindowTextLengthW.Call(hwnd)
	if n == 0 {
		return ""
	}
	buf := make([]uint16, int(n)+1)
	procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return windows.UTF16ToString(buf)
}

func shellExecute(verb, target, args, cwd string, showCmd uintptr) (uintptr, error) {
	if err := sealed(); err != nil {
		return 0, err
	}
	verbPtr, _ := windows.UTF16PtrFromString(verb)
	targetPtr, _ := windows.UTF16PtrFromString(target)
	var argsPtr, cwdPtr *uint16
	if args != "" {
		argsPtr, _ = windows.UTF16PtrFromString(args)
	}
	if cwd != "" {
		cwdPtr, _ = windows.UTF16PtrFromString(cwd)
	}
	r, _, _ := procShellExecuteW.Call(0,
		uintptr(unsafe.Pointer(verbPtr)), uintptr(unsafe.Pointer(targetPtr)),
		uintptr(unsafe.Pointer(argsPtr)), uintptr(unsafe.Pointer(cwdPtr)), showCmd)
	if r <= 32 {
		return r, fmt.Errorf("ShellExecuteW 失败（返回 %d）", r)
	}
	return r, nil
}

func startMenuShortcuts() []string {
	var paths []string
	for _, root := range []string{
		filepath.Join(os.Getenv("APPDATA"), "Microsoft", "Windows", "Start Menu", "Programs"),
		filepath.Join(os.Getenv("ProgramData"), "Microsoft", "Windows", "Start Menu", "Programs"),
	} {
		if root == "" {
			continue
		}
		_ = filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			if strings.EqualFold(filepath.Ext(path), ".lnk") {
				paths = append(paths, path)
			}
			return nil
		})
	}
	return paths
}

func matchStartMenu(name string) (string, bool) {
	query := strings.ToLower(strings.TrimSpace(strings.TrimSuffix(name, ".exe")))
	if query == "" {
		return "", false
	}
	best := ""
	bestScore := 0
	for _, path := range startMenuShortcuts() {
		app := strings.ToLower(strings.TrimSuffix(filepath.Base(path), filepath.Ext(path)))
		score := 0
		switch {
		case app == query:
			score = 1000
		case strings.HasPrefix(app, query):
			score = 800 - len(app)
		case strings.Contains(app, query):
			score = 600 - len(app)
		case strings.Contains(query, app):
			score = 500 - len(app)
		}
		if score > bestScore {
			best, bestScore = path, score
		}
	}
	return best, bestScore > 0
}

func waitWindowTitle(substr string, timeout time.Duration) bool {
	needle := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(substr), ".exe"))
	if needle == "" {
		return false
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		for _, w := range listWindows() {
			if strings.Contains(strings.ToLower(w.Title), needle) {
				return true
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return false
}

// launchAttr：Worker 内默认脱离 Job 启动（执行器关闭后应用继续运行），
// 只有 close_with_worker=true 才留在 Job 里随执行器一起结束。
func launchAttr(closeWithWorker bool) *syscall.SysProcAttr {
	attr := &syscall.SysProcAttr{HideWindow: true}
	if workerActive.Load() && !closeWithWorker {
		attr.CreationFlags = createBreakawayFromJob
	}
	return attr
}

// launchDetached 让目标应用脱离 Worker 所在的 Job 启动：先用 CREATE_BREAKAWAY_FROM_JOB
// 拉起一个隐藏的 cmd（它已在 Job 外），再由它 `start` 目标；目标进程不继承 Job，
// Worker 被超时回收/停止/急停终止时不会跟着被杀（默认行为）。
func launchDetached(target string) error {
	if err := sealed(); err != nil {
		return err
	}
	cmd := exec.Command("cmd.exe", "/d", "/c", "start", "", target)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createBreakawayFromJob | createNoWindow,
	}
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("启动失败（脱离执行器）：%v", err)
	}
	return nil
}

func launchApp(name string, closeWithWorker bool) (string, error) {
	if workerActive.Load() {
		return gatedLaunch(name, closeWithWorker)
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return "", fmt.Errorf("mode=launch 时 name 不能为空")
	}
	// 默认不跟随执行器关闭：Worker 在 KILL_ON_JOB_CLOSE 的 Job 里，直接 ShellExecute
	// 拉起的应用会被一起杀掉；只有显式 close_with_worker=true 才保留在 Job 内。
	launch := func(target string) error {
		if workerActive.Load() && !closeWithWorker {
			return launchDetached(target)
		}
		_, err := shellExecute("open", target, "", "", 1)
		return err
	}
	// 简称（chrome / edge / 记事本 …）展开成开始菜单里的完整名称。
	if _, full := resolveAppAlias(name); full != "" {
		name = full
	}
	apps, lookupErr := listPackagedApps()
	pkg, err := matchPackage(apps, name)
	if err != nil {
		return "", err
	}
	if pkg.ID != "" {
		if err := launch("shell:AppsFolder\\" + pkg.ID); err != nil {
			return "", err
		}
		name = pkg.Name
	} else if strings.Contains(name, "!") {
		if lookupErr != nil {
			return "", lookupErr
		}
		return "", fmt.Errorf("AppsFolder 未登记该 app_id")
	} else if shortcut, ok := matchStartMenu(name); ok {
		if workerActive.Load() && !strings.EqualFold(strings.TrimSuffix(filepath.Base(shortcut), filepath.Ext(shortcut)), name) {
			return "", fmt.Errorf("请提供完整的开始菜单名称")
		}
		if err := launch(shortcut); err != nil {
			return "", err
		}
	} else if workerActive.Load() {
		return "", fmt.Errorf("内置 Worker 仅启动已登记的应用")
	} else if _, err := shellExecute("open", name, "", "", 1); err != nil {
		return "", fmt.Errorf("开始菜单里没有找到 %q，也不可直接启动：%v", name, err)
	}
	markSent()
	if waitWindowTitle(name, 5*time.Second) {
		return fmt.Sprintf("%s launched.", name), nil
	}
	return fmt.Sprintf("Launching %s sent, but window not detected yet.", name), nil
}

type launchResult struct {
	PID        int      `json:"pid"`
	Executable string   `json:"executable"`
	Args       []string `json:"args"`
	Cwd        string   `json:"cwd"`
}

func launchExecutable(executable string, args []string, cwd string, closeWithWorker bool) (string, error) {
	path, err := filepath.Abs(executable)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return "", fmt.Errorf("可执行文件不存在：%s", path)
	}
	if cwd != "" {
		dir, err := filepath.Abs(cwd)
		if err != nil || !dirExists(dir) {
			return "", fmt.Errorf("工作目录不存在：%s", cwd)
		}
		cwd = dir
	}
	cmd := exec.Command(path, args...)
	cmd.Dir = cwd
	cmd.SysProcAttr = launchAttr(closeWithWorker)
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("启动失败：%v", err)
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	raw, _ := json.MarshalIndent(launchResult{PID: pid, Executable: path, Args: args, Cwd: cwd}, "", "  ")
	return string(raw), nil
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func ensureForeground(hwnd uintptr) error {
	if err := checkAppWindow(hwnd); err != nil {
		return err
	}
	if hwnd == 0 {
		return fmt.Errorf("无效窗口句柄")
	}
	if foregroundWindow() == hwnd {
		return nil
	}
	if err := sealed(); err != nil {
		return err
	}
	// 同一进程的弹窗/菜单（菜单激活时前台是 #32768 一类的弹窗窗口，而不是被点名的主窗口）
	// 按目标已在前台处理：不去抢前台（避免把已打开的菜单关掉）。
	if pid := windowPID(hwnd); pid != 0 && windowPID(foregroundWindow()) == pid {
		return nil
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	}
	procSetForegroundWindow.Call(hwnd)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if foregroundWindow() == hwnd {
			return nil
		}
		time.Sleep(30 * time.Millisecond)
	}
	// 前台锁定规则会拒绝 SetForegroundWindow；BringWindowToTop 至少把窗口提到 Z 序顶部。
	procBringWindowToTop.Call(hwnd)
	procSetForegroundWindow.Call(hwnd)
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if foregroundWindow() == hwnd {
			return nil
		}
		time.Sleep(30 * time.Millisecond)
	}
	// 仍被拒绝时依次尝试两种合法的降级：
	//   1) AttachThreadInput 把本线程输入状态挂到当前前台线程，再 SetForegroundWindow（系统认可前台线程共享）；
	//   2) 发一次 alt+tab（键盘输入本身就是“用户操作”信号），切到最近用过的窗口。
	if attachForeground(hwnd) {
		return nil
	}
	if !workerActive.Load() && altTabForeground(hwnd) {
		return nil
	}
	return fmt.Errorf("无法把窗口切到前台（可能被系统前台锁定规则拒绝；已尝试 SetForegroundWindow、AttachThreadInput 与 alt+tab）。可先手动点一下目标窗口，或用 Shortcut(alt+tab) 切过去后重试")
}

// attachForeground：共享当前前台线程的输入状态后把目标窗口置前。
func attachForeground(hwnd uintptr) bool {
	curRaw, _, _ := procGetCurrentThreadId.Call()
	cur := uint32(curRaw)
	fgThread := windowThreadID(foregroundWindow())
	if cur == 0 || fgThread == 0 || fgThread == cur {
		return false
	}
	if r, _, _ := procAttachThreadInput.Call(uintptr(cur), uintptr(fgThread), 1); r == 0 {
		return false
	}
	defer procAttachThreadInput.Call(uintptr(cur), uintptr(fgThread), 0)
	procBringWindowToTop.Call(hwnd)
	procSetForegroundWindow.Call(hwnd)
	deadline := time.Now().Add(600 * time.Millisecond)
	for time.Now().Before(deadline) {
		if foregroundWindow() == hwnd {
			return true
		}
		time.Sleep(30 * time.Millisecond)
	}
	return false
}

// altTabForeground：发一次 alt+tab 并等待目标成为前台；没切到目标时再按一次还原原来的焦点。
func altTabForeground(hwnd uintptr) bool {
	if err := sendKeyChord("alt+tab"); err != nil {
		return false
	}
	wait := func(timeout time.Duration) bool {
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			if foregroundWindow() == hwnd {
				return true
			}
			time.Sleep(40 * time.Millisecond)
		}
		return false
	}
	if wait(800 * time.Millisecond) {
		return true
	}
	// 没切到目标：再按一次 alt+tab 托盘回到原来的窗口，尽量不留下副作用。
	_ = sendKeyChord("alt+tab")
	time.Sleep(200 * time.Millisecond)
	return false
}

func resizeApp(name string, loc, size []int) (string, error) {
	var hwnd uintptr
	var title string
	if strings.TrimSpace(name) == "" {
		hwnd = foregroundWindow()
		if hwnd == 0 {
			return "", fmt.Errorf("没有前台窗口可调整")
		}
		title = windowTitle(hwnd)
	} else {
		win, err := resolveWindow(name)
		if workerActive.Load() {
			win, err = findAppWindow(name)
		}
		if err != nil {
			return "", err
		}
		hwnd, title = win.HWND, win.Title
	}
	if err := checkAppWindow(hwnd); err != nil {
		return "", err
	}
	if err := sealed(); err != nil {
		return "", err
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	}
	var current rect
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&current)))
	x, y := current.Left, current.Top
	w, h := current.width(), current.height()
	if len(loc) == 2 {
		x, y = int32(loc[0]), int32(loc[1])
	}
	if len(size) == 2 {
		w, h = int32(size[0]), int32(size[1])
	}
	if w <= 0 || h <= 0 {
		return "", fmt.Errorf("窗口尺寸必须为正（得到 %dx%d）", w, h)
	}
	if r, _, _ := procSetWindowPos.Call(hwnd, 0, uintptr(uint32(x)), uintptr(uint32(y)),
		uintptr(uint32(w)), uintptr(uint32(h)), swpNoZOrder|swpNoActivate); r == 0 {
		return "", fmt.Errorf("SetWindowPos 失败")
	}
	return fmt.Sprintf("%s resized to %dx%d at %d,%d.", title, w, h, x, y), nil
}

func switchApp(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", fmt.Errorf("mode=switch 时 name 不能为空")
	}
	win, err := resolveWindow(name)
	if exe, full := resolveAppAlias(name); exe != "" {
		// 简称按进程找最前面的窗口，不依赖标题。
		var running bool
		if win, running = aliasWindow(exe); !running {
			return "", fmt.Errorf("%s 没有在运行", full)
		}
		err = nil
	} else if err != nil {
		return "", err
	}
	wasMinimized, _, _ := procIsIconic.Call(win.HWND)
	if err := ensureForeground(win.HWND); err != nil {
		return "", err
	}
	if wasMinimized != 0 {
		return fmt.Sprintf("Restored %s from minimized and switched to it.", win.Title), nil
	}
	return fmt.Sprintf("Switched to %s window.", win.Title), nil
}
