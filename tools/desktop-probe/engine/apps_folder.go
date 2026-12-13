//go:build windows

package engine

// apps_folder.go：从当前用户的 AppsFolder 读取已登记的打包应用。
// 只接受唯一的完整显示名或已枚举的 AUMID，不把外部字符串直接拼进 Shell 路径。

import (
	"fmt"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	getAppsFolder = shell32.NewProc("SHGetKnownFolderItem")
	folderApps    = guid(0x1e87508d, 0x89c2, 0x42f0, 0x8a, 0x7e, 0x64, 0x5a, 0x0f, 0x50, 0xca, 0x58)
	shellItemIID  = guid(0x43826d1e, 0xe718, 0x42ee, 0xbc, 0x55, 0xa1, 0xe2, 0x61, 0xc3, 0x7b, 0xfe)
	enumItemsID   = guid(0x94f60519, 0x2850, 0x4924, 0xaa, 0x5a, 0xd1, 0x5e, 0x84, 0x86, 0x80, 0x39)
	enumShellIID  = guid(0x70629033, 0xe363, 0x4a28, 0xa5, 0x67, 0x0d, 0xb7, 0x80, 0x06, 0xe6, 0xd7)
)

type packagedApp struct {
	Name string `json:"name"`
	ID   string `json:"app_id"`
}

func shellName(item obj, format uintptr) (string, error) {
	var raw *uint16
	if err := call(item, 5, format, uintptr(unsafe.Pointer(&raw))); err != nil {
		return "", err
	}
	if raw == nil {
		return "", fmt.Errorf("AppsFolder 项目缺少名称")
	}
	defer procCoTaskMemFree.Call(uintptr(unsafe.Pointer(raw)))
	return windows.UTF16PtrToString(raw), nil
}

func readPackaged(item obj) (packagedApp, bool) {
	defer item.release()
	id, err := shellName(item, 0x80018001) // SIGDN_PARENTRELATIVEPARSING
	if err != nil || !validAppID(id) {
		return packagedApp{}, false
	}
	name, err := shellName(item, 0)
	return packagedApp{Name: name, ID: id}, err == nil && name != ""
}

func validAppID(id string) bool {
	family, app, ok := strings.Cut(id, "!")
	if !ok || !strings.Contains(family, "_") || app == "" {
		return false
	}
	for _, ch := range family + app {
		if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || strings.ContainsRune("._-", ch)) {
			return false
		}
	}
	return true
}

func listPackagedApps() ([]packagedApp, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	owned, err := coInit()
	if err != nil {
		return nil, err
	}
	if owned {
		defer coUninit()
	}
	var folder, items obj
	hr, _, _ := getAppsFolder.Call(uintptr(unsafe.Pointer(&folderApps)), 0, 0, uintptr(unsafe.Pointer(&shellItemIID)), uintptr(unsafe.Pointer(&folder)))
	if err := check("SHGetKnownFolderItem", hr); err != nil {
		return nil, err
	}
	defer folder.release()
	if err := call(folder, 3, 0, uintptr(unsafe.Pointer(&enumItemsID)), uintptr(unsafe.Pointer(&enumShellIID)), uintptr(unsafe.Pointer(&items))); err != nil {
		return nil, err
	}
	defer items.release()
	var apps []packagedApp
	for i := 0; i < 8192; i++ {
		var item obj
		var got uint32
		if err := call(items, 3, 1, uintptr(unsafe.Pointer(&item)), uintptr(unsafe.Pointer(&got))); err != nil {
			return nil, err
		}
		if got == 0 || item == 0 {
			return apps, nil
		}
		if a, ok := readPackaged(item); ok {
			apps = append(apps, a)
		}
	}
	return nil, fmt.Errorf("AppsFolder 枚举超出预算")
}

func matchPackage(apps []packagedApp, query string) (packagedApp, error) {
	var hit packagedApp
	for _, a := range apps {
		if !strings.EqualFold(a.Name, query) && !strings.EqualFold(a.ID, query) {
			continue
		}
		if hit.ID != "" && hit.ID != a.ID {
			return packagedApp{}, fmt.Errorf("多个商店应用同名，请用 App(mode=packages) 查明 app_id")
		}
		hit = a
	}
	return hit, nil
}

func packageList(query string) callResult {
	apps, err := listPackagedApps()
	if err != nil {
		return errResult(err.Error())
	}
	var b strings.Builder
	for _, a := range apps {
		if query == "" || containsFold(a.Name, query) || containsFold(a.ID, query) {
			fmt.Fprintf(&b, "%s\t%s\n", a.Name, a.ID)
		}
	}
	if b.Len() == 0 {
		return textResult("没有匹配的商店应用")
	}
	return textResult(b.String())
}
