//go:build windows

package clipboard

// clipboard_files_windows.go：系统剪贴板文件列表（CF_HDROP）的 Win32 读写外壳。
// 字节拼装 / 解析在 clipboard_files.go（无 build tag，可单测），这里只做 API 调用。
//
// 线程纪律（最容易踩的坑）：OpenClipboard 与 CloseClipboard 必须在同一个 OS 线程上，
// 否则会死锁。Wails 自己的 pkg/w32.SetClipboardText 也是先 runtime.LockOSThread()，
// 本文件两个入口同样整段包住。

import (
	"encoding/binary"
	"fmt"
	"runtime"
	"strings"
	"unsafe"
)

// cfHDROP 是「文件列表」剪贴板格式：内容是一段 DROPFILES 结构 + 路径列表。
// 资源管理器、桌面、微信、邮件客户端、IDE 的文件粘贴认的都是它。
const cfHDROP = 15

// Preferred DropEffect：Explorer 约定的注册剪贴板格式名，内容是一个 DWORD。
// 资源管理器按它决定「粘贴」是复制还是移动。
const (
	dropEffectCopy            = 1 // DROPEFFECT_COPY
	dropEffectMove            = 2 // DROPEFFECT_MOVE：剪切
	preferredDropEffectFormat = "Preferred DropEffect"
	gmemMoveable              = 0x0002 // GMEM_MOVEABLE：SetClipboardData 只接受可移动的全局内存
)

var (
	procEmptyClipboard   = modUser32Clip.NewProc("EmptyClipboard")
	procSetClipboardData = modUser32Clip.NewProc("SetClipboardData")
	procGlobalAlloc      = modKernel32Clip.NewProc("GlobalAlloc")
	procGlobalFree       = modKernel32Clip.NewProc("GlobalFree")
)

// SetFiles 把文件 / 目录列表写进系统剪贴板（CF_HDROP），并用 Preferred DropEffect 表达
// 复制（COPY）还是剪切（MOVE）。写的是静态数据、不走延迟渲染（WM_RENDERFORMAT）：
// 路径列表只有几百字节，静态数据还能在 owner 退出后由 Windows 接管——用户复制完关掉
// 应用，资源管理器仍能粘贴。
//
// 只写剪贴板，不动文件：剪切语义延迟到「目标处粘贴」才生效。
func SetFiles(paths []string, cut bool) error {
	cleaned := make([]string, 0, len(paths))
	for _, path := range paths {
		if trimmed := strings.TrimSpace(path); trimmed != "" {
			cleaned = append(cleaned, trimmed)
		}
	}
	if len(cleaned) == 0 {
		return fmt.Errorf("没有要写入剪贴板的文件")
	}
	data := buildDropFiles(cleaned)
	effect := uint32(dropEffectCopy)
	if cut {
		effect = dropEffectMove
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if !openClipboardWithRetry() {
		return fmt.Errorf("系统剪贴板被其他程序占用，请稍后重试")
	}
	defer procCloseClipboard.Call()

	// EmptyClipboard 是必走的一步：写 CF_HDROP 会清掉剪贴板里原有的文字/图片，
	// 与资源管理器「复制文件后旧文本粘不出来」的系统行为一致。
	if ok, _, err := procEmptyClipboard.Call(); ok == 0 {
		return fmt.Errorf("清空系统剪贴板失败：%w", err)
	}
	if err := setClipboardFormat(cfHDROP, data); err != nil {
		return err
	}
	if format := registerClipboardFormat(preferredDropEffectFormat); format != 0 {
		var buf [4]byte
		binary.LittleEndian.PutUint32(buf[:], effect)
		if err := setClipboardFormat(format, buf[:]); err != nil {
			return fmt.Errorf("写入剪切标记失败：%w", err)
		}
	}
	return nil
}

// setClipboardFormat 把一段字节放进 GMEM_MOVEABLE 全局内存再交给剪贴板。
// SetClipboardData 成功后所有权归系统，不能再 GlobalFree；只有失败才自己释放。
func setClipboardFormat(format uintptr, data []byte) error {
	handle, _, err := procGlobalAlloc.Call(gmemMoveable, uintptr(len(data)))
	if handle == 0 {
		return fmt.Errorf("分配剪贴板内存失败（%d 字节）：%w", len(data), err)
	}
	ptr, _, lockErr := procGlobalLock.Call(handle)
	if ptr == 0 {
		procGlobalFree.Call(handle)
		return fmt.Errorf("锁定剪贴板内存失败：%w", lockErr)
	}
	copy(unsafe.Slice((*byte)(unsafe.Pointer(ptr)), len(data)), data)
	// GlobalUnlock 的返回值不可靠（引用计数归零时返回 0 + ERROR_SUCCESS），忽略。
	procGlobalUnlock.Call(handle)
	if ok, _, setErr := procSetClipboardData.Call(format, handle); ok == 0 {
		procGlobalFree.Call(handle)
		return fmt.Errorf("写入系统剪贴板失败：%w", setErr)
	}
	return nil
}

// Files 读系统剪贴板里的文件列表（资源管理器或其它程序复制 / 剪切过来的）。
// 没有文件时返回空列表且不报错 —— 调用方据此回退到应用内存里的剪贴板。
func Files() (ClipboardFiles, error) {
	if ok, _, _ := procIsClipFormatAvail.Call(cfHDROP); ok == 0 {
		return ClipboardFiles{}, nil
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if !openClipboardWithRetry() {
		return ClipboardFiles{}, fmt.Errorf("系统剪贴板被其他程序占用，请稍后重试")
	}
	defer procCloseClipboard.Call()

	// 两次调用之间剪贴板可能已被别的程序改写，读不到就当「没有文件」。
	data := readFormatLocked(cfHDROP)
	if len(data) == 0 {
		return ClipboardFiles{}, nil
	}
	paths, err := parseDropFiles(data)
	if err != nil {
		return ClipboardFiles{}, err
	}
	files := describeEntries(paths)
	// 资源管理器「剪切」写 DROPEFFECT_MOVE；只认这一个值——DROPEFFECT_LINK/COPY 与
	// 混合值（3）都按复制处理，宁可多留一份文件也不误删用户的源文件。
	files.Cut = preferredDropEffectLocked() == dropEffectMove
	return files, nil
}

// preferredDropEffectLocked 读 Preferred DropEffect 的 DWORD 值；调用方必须已经 OpenClipboard。
func preferredDropEffectLocked() uint32 {
	format := registerClipboardFormat(preferredDropEffectFormat)
	if format == 0 {
		return 0
	}
	data := readFormatLocked(format)
	if len(data) < 4 {
		return 0
	}
	return binary.LittleEndian.Uint32(data[:4])
}
