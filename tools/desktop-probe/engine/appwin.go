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
)

const (
	swRestore     = 9
	swpNoZOrder   = 0x0004
	swpNoActivate = 0x0010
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

func launchApp(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", fmt.Errorf("mode=launch 时 name 不能为空")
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
		if _, err := shellExecute("open", "shell:AppsFolder\\"+pkg.ID, "", "", 1); err != nil {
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
		if _, err := shellExecute("open", shortcut, "", "", 1); err != nil {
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

func launchExecutable(executable string, args []string, cwd string) (string, error) {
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
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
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
	if hwnd == 0 {
		return fmt.Errorf("无效窗口句柄")
	}
	if foregroundWindow() == hwnd {
		return nil
	}
	if err := sealed(); err != nil {
		return err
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
	return fmt.Errorf("无法把窗口切到前台（可能被系统前台锁定规则拒绝）")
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
		if err != nil {
			return "", err
		}
		hwnd, title = win.HWND, win.Title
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
