//go:build windows

package engine

// shell_folder.go：从 ShellWindows 集合按 HWND 确认 Explorer 文件夹。
// 不根据相似标题猜路径，多个同句柄实例或不同活动标签时保留 UIA 结果。
import (
	"path/filepath"
	"strings"
	"unsafe"
)

func shellFolderPath(w windowInfo) string {
	clsid := guid(0x9ba05972, 0xf6a8, 0x11cf, 0xa4, 0x42, 0, 0xa0, 0xc9, 0x0a, 0x8f, 0x39)
	iid := guid(0x20400, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46)
	var shell obj
	hr, _, _ := procCoCreateInstance.Call(uintptr(unsafe.Pointer(&clsid)), 0, 4, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&shell)))
	if uint32(hr) != 0 || shell == 0 {
		return ""
	}
	defer shell.release()
	count, err := appProperty(shell, "Count", nil)
	defer count.clear()
	if err != nil || count.tag != 3 || uint32(count.data[0]) > 64 {
		return ""
	}
	path := ""
	for i := 0; i < int(uint32(count.data[0])); i++ {
		p, matched := shellEntry(shell, i, w.HWND)
		if !matched {
			continue
		}
		if path != "" || p == "" {
			return ""
		}
		path = p
	}
	if path == "" || !filepath.IsAbs(path) {
		return ""
	}
	title := strings.TrimSuffix(strings.TrimSuffix(w.Title, " - 文件资源管理器"), " - File Explorer")
	if !strings.EqualFold(title, filepath.Base(path)) && !strings.EqualFold(title, path) {
		return ""
	}
	return path
}

func shellEntry(shell obj, i int, hwnd uintptr) (string, bool) {
	index := appVariant{tag: 3, data: [2]uintptr{uintptr(i)}}
	item, err := dispatchRead(shell, "Item", &index, 1)
	defer item.clear()
	if err != nil || item.tag != 9 || item.data[0] == 0 {
		return "", false
	}
	window := obj(item.data[0])
	handle, err := appProperty(window, "HWND", nil)
	defer handle.clear()
	if err != nil || (handle.tag != 3 && handle.tag != 20) || uint32(handle.data[0]) != uint32(hwnd) {
		return "", false
	}
	for _, key := range []string{"Document", "Folder", "Self"} {
		field, e := appProperty(window, key, nil)
		defer field.clear()
		if e != nil || field.tag != 9 || field.data[0] == 0 {
			return "", true
		}
		window = obj(field.data[0])
	}
	value, err := appProperty(window, "Path", nil)
	defer value.clear()
	if err != nil {
		return "", true
	}
	raw, _ := appScalar(&value)
	path, _ := raw.(string)
	return path, true
}
