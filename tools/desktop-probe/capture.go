//go:build windows

package main

// capture.go：GDI 截图（BitBlt），整屏/区域/窗口矩形。

import (
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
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
	srcCopy       = 0x00CC0020
	captureBlt    = 0x40000000
	dibRGBColors  = 0
	biRGB         = 0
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
func captureRect(r rect) (*image.RGBA, error) {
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
	ok, _, e := procBitBlt.Call(mem, 0, 0, uintptr(w), uintptr(h), screen, uintptr(int32(r.Left)), uintptr(int32(r.Top)), srcCopy|captureBlt)
	if ok == 0 {
		return nil, fmt.Errorf("BitBlt 失败：%v", e)
	}

	bi := bitmapInfo{Header: bitmapInfoHeader{
		Size: uint32(unsafe.Sizeof(bitmapInfoHeader{})), Width: int32(w), Height: -int32(h),
		Planes: 1, BitCount: 32, Compression: biRGB,
	}}
	buf := make([]byte, w*h*4)
	got, _, e := procGetDIBits.Call(mem, hbm, 0, uintptr(h), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&bi)), dibRGBColors)
	if got == 0 {
		return nil, fmt.Errorf("GetDIBits 失败：%v", e)
	}
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for i := 0; i < w*h; i++ {
		b, g, r := buf[i*4+0], buf[i*4+1], buf[i*4+2]
		img.SetRGBA(i%w, i/w, color.RGBA{R: r, G: g, B: b, A: 255})
	}
	return img, nil
}

func captureScreen() (*image.RGBA, error) {
	return captureRect(virtualScreen())
}

func captureWindow(hwnd uintptr) (*image.RGBA, error) {
	var r rect
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	if r.width() <= 0 || r.height() <= 0 {
		return nil, fmt.Errorf("窗口矩形为空")
	}
	return captureRect(r)
}

func savePNG(img *image.RGBA, path string) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return png.Encode(f, img)
}

func pngBytes(img *image.RGBA) ([]byte, error) {
	var buf bytesBuffer
	if err := png.Encode(&buf, img); err != nil {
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
