//go:build windows

package engine

// Window titles are selectors only. App policy binds to the target process
// image or a Windows-assigned package identity, and to a concrete process
// generation and window during an approved operation.
import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"unsafe"

	"desktopprobe/apppolicy"
	"golang.org/x/sys/windows"
)

var errUnknownApp = errors.New("无法可靠确认桌面应用身份，未执行。请指定唯一窗口或已登记的应用")
var errChangedApp = errors.New("应用目标已变化，审批已失效。请重新观察后再操作")

type appTarget struct {
	id, name, image, stamp string
	hwnd                   uintptr
	pid                    uint32
	created                windows.Filetime
	hosted                 hostedWindow
}

func localImage(path string) (appTarget, error) {
	if !apppolicy.ValidID(path) || !filepath.IsAbs(path) {
		return appTarget{}, errUnknownApp
	}
	drive, err := windows.UTF16PtrFromString(filepath.VolumeName(path) + `\`)
	if err != nil || windows.GetDriveType(drive) != windows.DRIVE_FIXED {
		return appTarget{}, errUnknownApp
	}
	f, err := os.Open(path)
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	defer f.Close()
	buf := make([]uint16, 1025)
	h := windows.Handle(f.Fd())
	n, err := windows.GetFinalPathNameByHandle(h, &buf[0], uint32(len(buf)), 0)
	if err != nil || n >= uint32(len(buf)) {
		return appTarget{}, errUnknownApp
	}
	resolved := strings.TrimPrefix(windows.UTF16ToString(buf[:n]), `\\?\`)
	if !apppolicy.ValidID(resolved) || !filepath.IsAbs(resolved) {
		return appTarget{}, errUnknownApp
	}
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &info) != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return appTarget{}, errUnknownApp
	}
	stamp := fmt.Sprintf("%x/%x/%x/%x", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow, info.LastWriteTime.Nanoseconds())
	return appTarget{id: resolved, name: filepath.Base(resolved), image: resolved, stamp: stamp}, nil
}

var getProcessAUMID = kernel32.NewProc("GetApplicationUserModelId")
var getProcessFamily = kernel32.NewProc("GetPackageFamilyName")

func processPackage(h windows.Handle) (string, error) {
	if getProcessFamily.Find() != nil || getProcessAUMID.Find() != nil {
		return "", errUnknownApp
	}
	var family, id [512]uint16
	n := uint32(len(family))
	status, _, _ := getProcessFamily.Call(uintptr(h), uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&family[0])))
	if status == 15700 {
		return "", nil
	} // APPMODEL_ERROR_NO_PACKAGE
	if status != 0 {
		return "", errUnknownApp
	}
	n = uint32(len(id))
	status, _, _ = getProcessAUMID.Call(uintptr(h), uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&id[0])))
	pkg := windows.UTF16ToString(id[:])
	if status != 0 || !validAppID(pkg) || !apppolicy.ValidID(pkg) || !strings.HasPrefix(pkg, windows.UTF16ToString(family[:])+"!") {
		return "", errUnknownApp
	}
	return pkg, nil
}

// uwpHostedApp：打包应用（UWP）的顶层窗口由共享的 ApplicationFrameHost.exe 承载，
// 宿主进程本身不是可授权的身份（多个应用共用一个宿主）。真正属于该窗口的应用是它下面的
// Windows.UI.Core.CoreWindow 子窗口所属的进程；身份只认内核按进程句柄分配的包身份
// （GetPackageFamilyName / GetApplicationUserModelId），不读窗口标题，也不信任窗口属性里
// 可以伪造的 AUMID。找不到唯一打包子进程、或该进程没有包身份时一律拒绝。
type uwpChildScan struct {
	host, child uint32
	core        uintptr
	conflict    bool
}

func (s *uwpChildScan) record(hwnd uintptr, pid uint32) bool {
	if s.core != 0 || pid == 0 || pid == s.host {
		s.conflict = true
		return false
	}
	s.core, s.child = hwnd, pid
	return true
}

var uwpChildProbeMu sync.Mutex

var uwpChildProbe uwpChildScan

var uwpChildProbeCallback = windows.NewCallback(func(ch, _ uintptr) uintptr {
	if nativeClass(ch) == coreWindowClass && !uwpChildProbe.record(ch, windowPID(ch)) {
		return 0
	}
	return 1
})

// MCP 请求串行处理，EnumChildWindows 在调用线程同步回调（同 native_buttons.go 的约定）。
func findHostedCore(hwnd uintptr, hostPID uint32) uwpChildScan {
	uwpChildProbeMu.Lock()
	defer uwpChildProbeMu.Unlock()
	uwpChildProbe = uwpChildScan{host: hostPID}
	probeEnumChildren.Call(hwnd, uwpChildProbeCallback, 0)
	found := uwpChildProbe
	uwpChildProbe = uwpChildScan{}
	return found
}

func uwpHostedApp(hwnd uintptr, hostPID uint32, hostCreated windows.Filetime) (appTarget, error) {
	found := findHostedCore(hwnd, hostPID)
	if found.conflict || found.core == 0 {
		return appTarget{}, errors.New("无法核验宿主窗口的唯一应用包，未执行。请确认目标应用窗口后重新观察")
	}
	childPID := found.child
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, childPID)
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	defer windows.CloseHandle(h)
	var path [1025]uint16
	n := uint32(len(path))
	if windows.QueryFullProcessImageName(h, 0, &path[0], &n) != nil {
		return appTarget{}, errUnknownApp
	}
	a, err := localImage(windows.UTF16ToString(path[:n]))
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	// 非打包可执行文件借宿主窗口呈现时没有系统分配的包身份，仍然拒绝。
	id, err := processPackage(h)
	if err != nil || id == "" {
		return appTarget{}, errUnknownApp
	}
	var created, exit, k, u windows.Filetime
	if windows.GetProcessTimes(h, &created, &exit, &k, &u) != nil || windowPID(hwnd) != hostPID {
		return appTarget{}, errChangedApp
	}
	a.id = id
	a.hosted = hostedWindow{core: found.core, pid: childPID, created: created}
	if !a.hosted.belongsTo(hwnd) || findHostedCore(hwnd, hostPID) != found {
		return appTarget{}, errHostedChanged
	}
	a.hwnd, a.pid, a.created = hwnd, hostPID, hostCreated
	return a, nil
}

func windowApp(hwnd uintptr) (appTarget, error) {
	pid := windowPID(hwnd)
	if pid == 0 {
		return appTarget{}, errUnknownApp
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	defer windows.CloseHandle(h)
	var path [1025]uint16
	n := uint32(len(path))
	if windows.QueryFullProcessImageName(h, 0, &path[0], &n) != nil {
		return appTarget{}, errUnknownApp
	}
	exe := windows.UTF16ToString(path[:n])
	if strings.EqualFold(filepath.Base(exe), "ApplicationFrameHost.exe") {
		dir, dirErr := windows.GetSystemDirectory()
		img, imageErr := localImage(exe)
		if dirErr != nil || imageErr != nil || !strings.EqualFold(filepath.Join(dir, "ApplicationFrameHost.exe"), img.id) {
			return appTarget{}, errUnknownApp
		}
		var hostCreated, exit, k, u windows.Filetime
		if windows.GetProcessTimes(h, &hostCreated, &exit, &k, &u) != nil || windowPID(hwnd) != pid {
			return appTarget{}, errChangedApp
		}
		return uwpHostedApp(hwnd, pid, hostCreated)
	}
	a, err := localImage(exe)
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	var exit, k, u windows.Filetime
	if windows.GetProcessTimes(h, &a.created, &exit, &k, &u) != nil || windowPID(hwnd) != pid {
		return appTarget{}, errChangedApp
	}
	a.hwnd, a.pid = hwnd, pid
	id, err := processPackage(h)
	if err != nil {
		return appTarget{}, err
	}
	if id != "" {
		a.id = id
	}
	return a, nil
}

// IShellLinkW::GetPath + GetArguments, IPersistFile::Load. Only resolve
// unambiguous registered links to a local executable, never run the .lnk or
// trust data, parameters, shell commands or URLs embedded in the shortcut.
func shortcutImage(path string) (appTarget, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	owned, err := coInit()
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	if owned {
		defer coUninit()
	}
	clsid := guid(0x00021401, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46)
	iid := guid(0x000214f9, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46)
	fileIID := guid(0x0000010b, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46)
	link, err := createInstance(&clsid, &iid)
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	defer link.release()
	file, err := queryInterface(link, &fileIID, "IPersistFile")
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	defer file.release()
	src, err := windows.UTF16PtrFromString(path)
	if err != nil || call(file, 5, uintptr(unsafe.Pointer(src)), 0) != nil {
		return appTarget{}, errUnknownApp
	}
	var exe, argv [32768]uint16
	if call(link, 3, uintptr(unsafe.Pointer(&exe[0])), uintptr(len(exe)), 0, 4) != nil || exe[0] == 0 {
		return appTarget{}, errors.New("无法核验快捷方式的程序路径，请手动启动后再选择窗口")
	}
	if call(link, 10, uintptr(unsafe.Pointer(&argv[0])), uintptr(len(argv))) != nil {
		return appTarget{}, errors.New("无法核验快捷方式的启动参数，请手动启动后再选择窗口")
	}
	return shortcutTarget(windows.UTF16ToString(exe[:]), windows.UTF16ToString(argv[:]))
}

func shortcutTarget(path, args string) (appTarget, error) {
	if args != "" {
		return appTarget{}, errors.New("快捷方式包含额外启动参数，未执行。请手动启动后再选择窗口")
	}
	return localImage(path)
}

func launchTarget(name string) (appTarget, error) {
	if chromeAlias(name) {
		return installedChrome()
	}
	apps, err := listPackagedApps()
	if err != nil {
		return appTarget{}, errUnknownApp
	}
	return registeredTarget(name, apps, startMenuShortcuts)
}

func registeredTarget(name string, apps []packagedApp, links func() []string) (appTarget, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return appTarget{}, errUnknownApp
	}
	if _, full := resolveAppAlias(name); full != "" {
		name = full
	}
	pkg, err := matchPackage(apps, name)
	if err != nil {
		return appTarget{}, err
	}
	if pkg.ID != "" && apppolicy.ValidID(pkg.ID) {
		return appTarget{id: pkg.ID, name: pkg.Name}, nil
	}
	if strings.Contains(name, "!") {
		return appTarget{}, errUnknownApp
	}
	path := ""
	for _, p := range links() {
		if strings.EqualFold(strings.TrimSuffix(filepath.Base(p), filepath.Ext(p)), name) {
			if path != "" {
				return appTarget{}, errAmbiguous
			}
			path = p
		}
	}
	if path == "" {
		return appTarget{}, errUnknownApp
	}
	return shortcutImage(path)
}

// Extract a small, local PNG. No URLs, file handles or model-supplied icons
// enter the approval component. A missing icon is not evidence of identity.
func appIcon(a appTarget) string {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var info struct {
		Icon        uintptr
		Index       int32
		Attributes  uint32
		DisplayName [260]uint16
		TypeName    [80]uint16
	}
	flags := uintptr(0x100) // SHGFI_ICON
	var ptr uintptr
	if a.image != "" {
		path, err := windows.UTF16PtrFromString(a.image)
		if err != nil {
			return ""
		}
		ptr = uintptr(unsafe.Pointer(path))
		defer runtime.KeepAlive(path)
	} else {
		if !validAppID(a.id) {
			return ""
		}
		owned, err := coInit()
		if err != nil {
			return ""
		}
		if owned {
			defer coUninit()
		}
		path, err := windows.UTF16PtrFromString(`shell:AppsFolder\` + a.id)
		if err != nil {
			return ""
		}
		hr, _, _ := shell32.NewProc("SHParseDisplayName").Call(uintptr(unsafe.Pointer(path)), 0, uintptr(unsafe.Pointer(&ptr)), 0, 0)
		if hr != 0 || ptr == 0 {
			return ""
		}
		defer procCoTaskMemFree.Call(ptr)
		flags |= 8 // SHGFI_PIDL
	}
	shell32.NewProc("SHGetFileInfoW").Call(ptr, 0, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info), flags)
	if info.Icon == 0 {
		return ""
	}
	defer user32.NewProc("DestroyIcon").Call(info.Icon)
	bitmap, _, _, err := iconBitmap(info.Icon)
	if err != nil {
		return ""
	}
	var out bytes.Buffer
	if png.Encode(&out, bitmap) != nil || out.Len() > 32<<10 {
		return ""
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(out.Bytes())
}
