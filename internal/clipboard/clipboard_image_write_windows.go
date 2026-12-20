//go:build windows

package clipboard

// clipboard_image_write_windows.go：把图片写进系统剪贴板（截图「复制」的落点）。
//
// 写两个格式、顺序固定：先放注册格式 "PNG"（原样字节、保留 alpha），再放 CF_DIB（ImageDataURL
// 的回退口径）。现代应用优先取 PNG，老应用回落 DIB；只写 PNG 一部分应用认不出来，只写 DIB
// 会丢 alpha。写的是静态数据、不走延迟渲染：应用退出后别的程序仍能粘贴。

import (
	"bytes"
	"fmt"
	"image/png"
	"runtime"
)

// pngFormatName 是约定的剪贴板 PNG 注册格式名（与 ImageDataURL 读取时同名）。
const pngFormatName = "PNG"

// SetImage 把 PNG 字节写进系统剪贴板（PNG + CF_DIB）。
func SetImage(pngData []byte) error {
	img, err := png.Decode(bytes.NewReader(pngData))
	if err != nil {
		return fmt.Errorf("PNG 解码失败：%w", err)
	}
	dib, err := encodeDIB(img)
	if err != nil {
		return err
	}
	pngFormat := registerClipboardFormat(pngFormatName)
	if pngFormat == 0 {
		return fmt.Errorf("注册剪贴板 PNG 格式失败")
	}

	// OpenClipboard 与 CloseClipboard 必须在同一个 OS 线程上。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if !openClipboardWithRetry() {
		return fmt.Errorf("系统剪贴板被其他程序占用，请稍后重试")
	}
	defer procCloseClipboard.Call()
	if ok, _, err := procEmptyClipboard.Call(); ok == 0 {
		return fmt.Errorf("清空系统剪贴板失败：%w", err)
	}
	if err := setClipboardFormat(pngFormat, pngData); err != nil {
		return fmt.Errorf("写入 PNG 失败：%w", err)
	}
	if err := setClipboardFormat(uintptr(cfDIB), dib); err != nil {
		return fmt.Errorf("写入位图失败：%w", err)
	}
	return nil
}
