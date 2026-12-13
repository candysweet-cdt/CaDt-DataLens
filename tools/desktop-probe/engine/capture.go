//go:build windows

package engine

// capture.go：GDI 截图（BitBlt），整屏/区域/窗口矩形。

import (
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"unsafe"
)

var (
	procCreateCompatibleDC     = gdi32.NewProc("CreateCompatibleDC")
	procCreateCompatibleBitmap = gdi32.NewProc("CreateCompatibleBitmap")
	procSelectObject           = gdi32.NewProc("SelectObject")
	procDeleteObject           = gdi32.NewProc("DeleteObject")
	procDeleteDC               = gdi32.NewProc("DeleteDC")
	procBitBlt                 = gdi32.NewProc("BitBlt")
	procGetDIBits              = gdi32.NewProc("GetDIBits")
)

const (
	srcCopy      = 0x00CC0020
	captureBlt   = 0x40000000
	dibRGBColors = 0
	biRGB        = 0
)

type bitmapInfoHeader struct {
	Size          uint32
	Width         int32
	Height        int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}

type bitmapInfo struct {
	Header bitmapInfoHeader
	Colors [1]uint32
}

// captureRect 截取虚拟桌面坐标里的一个矩形（物理像素）。
func captureRect(r rect) (*image.RGBA, error) { return capturePixels(r, 0) }

var procPrintProbeWindow = user32.NewProc("PrintWindow")

func capturePixels(r rect, hwnd uintptr) (*image.RGBA, error) {
	w, h := int(r.width()), int(r.height())
	if w <= 0 || h <= 0 {
		return nil, fmt.Errorf("截图区域为空：%dx%d", w, h)
	}
	screen, _, _ := procGetDC.Call(0)
	if screen == 0 {
		return nil, fmt.Errorf("GetDC(0) 失败")
	}
	defer procReleaseDC.Call(0, screen)
	mem, _, _ := procCreateCompatibleDC.Call(screen)
	if mem == 0 {
		return nil, fmt.Errorf("CreateCompatibleDC 失败")
	}
	defer procDeleteDC.Call(mem)
	hbm, _, _ := procCreateCompatibleBitmap.Call(screen, uintptr(w), uintptr(h))
	if hbm == 0 {
		return nil, fmt.Errorf("CreateCompatibleBitmap 失败")
	}
	old, _, _ := procSelectObject.Call(mem, hbm)
	defer func() {
		procSelectObject.Call(mem, old)
		procDeleteObject.Call(hbm)
	}()
	if hwnd != 0 {
		ok, _, e := procPrintProbeWindow.Call(hwnd, mem, 2)
		if ok == 0 {
			return nil, fmt.Errorf("PrintWindow 失败：%v", e)
		}
	} else {
		ok, _, e := procBitBlt.Call(mem, 0, 0, uintptr(w), uintptr(h), screen, uintptr(int32(r.Left)), uintptr(int32(r.Top)), srcCopy|captureBlt)
		if ok == 0 {
			return nil, fmt.Errorf("BitBlt 失败：%v", e)
		}

	}
	procSelectObject.Call(mem, old)
	bi := bitmapInfo{Header: bitmapInfoHeader{
		Size: uint32(unsafe.Sizeof(bitmapInfoHeader{})), Width: int32(w), Height: -int32(h),
		Planes: 1, BitCount: 32, Compression: biRGB,
	}}
	buf := make([]byte, w*h*4)
	got, _, e := procGetDIBits.Call(mem, hbm, 0, uintptr(h), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&bi)), dibRGBColors)
	if got != uintptr(h) {
		return nil, fmt.Errorf("GetDIBits 失败：%v", e)
	}
	img := &image.RGBA{Pix: buf, Stride: w * 4, Rect: image.Rect(0, 0, w, h)}
	for i := 0; i < len(buf); i += 4 {
		buf[i], buf[i+2], buf[i+3] = buf[i+2], buf[i], 255
	}
	return img, nil
}

func captureScreen() (*image.RGBA, error) {
	return captureRect(virtualScreen())
}

func captureScreenRect() (*image.RGBA, rect, error) {
	r := virtualScreen()
	img, err := captureRect(r)
	return img, r, err
}

func captureWindow(hwnd uintptr) (*image.RGBA, error) {
	img, _, err := captureWindowRect(hwnd)
	return img, err
}

func captureWindowRect(hwnd uintptr) (*image.RGBA, rect, error) {
	var r rect
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	if r.width() <= 0 || r.height() <= 0 {
		return nil, r, fmt.Errorf("窗口矩形为空")
	}
	img, err := capturePixels(r, hwnd)
	return img, r, err
}

// nrgbaOf 把按直通 alpha 绘制的 *image.RGBA 转成 PNG 的正确表示。
// Go 的 image.RGBA 语义是预乘 alpha，而本项目绘制代码存的是直通 alpha；
// png.Encode 会对 RGBA 做反预乘，把半透明像素的 G/B 改坏，NRGBA 则按直通写出。
func nrgbaOf(img *image.RGBA) *image.NRGBA {
	return &image.NRGBA{Pix: img.Pix, Stride: img.Stride, Rect: img.Rect}
}

func saveNewPNG(img *image.RGBA, path string) error {
	if !filepath.IsAbs(path) || !strings.EqualFold(filepath.Ext(path), ".png") {
		return fmt.Errorf("请指定绝对 PNG 文件路径")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	err = png.Encode(f, nrgbaOf(img))
	closeErr := f.Close()
	if err != nil {
		return err
	}
	return closeErr
}

func savePNG(img *image.RGBA, path string) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return png.Encode(f, nrgbaOf(img))
}

func pngBytes(img *image.RGBA) ([]byte, error) {
	var buf bytesBuffer
	if err := png.Encode(&buf, nrgbaOf(img)); err != nil {
		return nil, err
	}
	return buf.b, nil
}

// bytesBuffer 是一个只进不出的最小 writer，省掉 bytes 包的额外 import。
type bytesBuffer struct{ b []byte }

func (w *bytesBuffer) Write(p []byte) (int, error) {
	w.b = append(w.b, p...)
	return len(p), nil
}
