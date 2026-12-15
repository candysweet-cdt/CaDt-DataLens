//go:build windows

package engine

// cursorart.go：虚拟鼠标图形。
// 箭头本体直接取 Windows 当前系统光标位图（LoadImage + GetIconInfo），保证与 Win11
// 指针同形；蓝色光晕由绘制层叠加。取不到系统光标时退回手绘轮廓。

import (
	"fmt"
	"image"
	"image/color"
	"math"
	"os"
	"sync"
	"unsafe"
)

const (
	cursorCanvas = 96
	cursorTipX   = cursorCanvas / 2
	cursorTipY   = cursorCanvas / 2

	idcArrow = 32512
)

var (
	procLoadCursorW   = user32.NewProc("LoadCursorW")
	procGetIconInfo   = user32.NewProc("GetIconInfo")
	procGetObjectW    = gdi32.NewProc("GetObjectW")
	procGetBitmapBits = gdi32.NewProc("GetBitmapBits")
)

type iconInfo struct {
	fIcon    uint32
	xHotspot uint32
	yHotspot uint32
	hbmMask  uintptr
	hbmColor uintptr
}

type gdiBitmap struct {
	Type       int32
	Width      int32
	Height     int32
	WidthBytes int32
	Planes     uint16
	BitsPixel  uint16
	Bits       uintptr
}

var cursorImageOnce = sync.OnceValue(func() *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, cursorCanvas, cursorCanvas))
	drawCursorHalo(img, cursorTipX, cursorTipY, color.RGBA{R: 0, G: 120, B: 212, A: 110})
	if bitmap, hx, hy, err := systemCursorBitmap(); err == nil {
		ox, oy := cursorTipX-int(hx), cursorTipY-int(hy)
		// 轮廓光：在指针边缘外 1px 铺一层青色，做出“AI 指针”的辨识度。
		rim := color.RGBA{R: 76, G: 194, B: 255, A: 255}
		for _, d := range [][2]int{{-1, 0}, {1, 0}, {0, -1}, {0, 1}, {-1, -1}, {1, -1}, {-1, 1}, {1, 1}} {
			blitCursorTint(img, bitmap, ox+d[0], oy+d[1], rim, 0.5)
		}
		blitCursor(img, tintSystemCursor(bitmap), ox, oy)
		return img
	} else {
		fmt.Fprintln(os.Stderr, "[cursor] 系统光标不可用，使用手绘回退：", err)
	}
	drawFallbackCursor(img)
	return img
})

// cursorImage 返回 64x64 的虚拟鼠标（系统箭头 + 蓝色光晕），进程内缓存。
func cursorImage() *image.RGBA { return cursorImageOnce() }

func drawCursorHalo(img *image.RGBA, tipX, tipY int, c color.RGBA) {
	for y := 0; y < img.Bounds().Dy(); y++ {
		for x := 0; x < img.Bounds().Dx(); x++ {
			r := math.Hypot(float64(x)+0.5-float64(tipX), float64(y)+0.5-float64(tipY))
			alpha := float64(c.A) * math.Exp(-r*r/(2*11*11)) * math.Max(0, math.Min(1, (24-r)/6))
			if alpha <= 0 {
				continue
			}
			blendPixel(img, x, y, color.RGBA{R: c.R, G: c.G, B: c.B, A: uint8(alpha)}, 1)
		}
	}
}

func blitCursor(dst, src *image.RGBA, ox, oy int) {
	bounds := dst.Bounds()
	for y := 0; y < src.Bounds().Dy(); y++ {
		for x := 0; x < src.Bounds().Dx(); x++ {
			c := src.RGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			dx, dy := ox+x, oy+y
			if !(image.Point{X: dx, Y: dy}.In(bounds)) {
				continue
			}
			blendPixel(dst, dx, dy, c, float64(c.A)/255)
		}
	}
}

// blitCursorTint 用指针的 alpha 掩码画一层纯色（轮廓光/描边），颜色由 tint 指定。
func blitCursorTint(dst, src *image.RGBA, ox, oy int, tint color.RGBA, alphaScale float64) {
	bounds := dst.Bounds()
	for y := 0; y < src.Bounds().Dy(); y++ {
		for x := 0; x < src.Bounds().Dx(); x++ {
			c := src.RGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			dx, dy := ox+x, oy+y
			if !(image.Point{X: dx, Y: dy}.In(bounds)) {
				continue
			}
			a := uint8(float64(c.A) * alphaScale)
			if a == 0 {
				continue
			}
			blendPixel(dst, dx, dy, color.RGBA{R: tint.R, G: tint.G, B: tint.B, A: a}, 1)
		}
	}
}

// tintSystemCursor 保留系统指针的形状与明暗结构，把白色本体染成冰蓝渐变、
// 深色描边染成深海军蓝，做出区别于系统默认指针的 AI 配色。
func tintSystemCursor(src *image.RGBA) *image.RGBA {
	dst := image.NewRGBA(src.Bounds())
	h := float64(src.Bounds().Dy())
	for y := 0; y < src.Bounds().Dy(); y++ {
		by := float64(y) / math.Max(1, h-1)
		body := color.RGBA{
			R: uint8(255 - 60*by),
			G: uint8(255 - 25*by),
			B: 255,
		}
		for x := 0; x < src.Bounds().Dx(); x++ {
			c := src.RGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			lum := (0.299*float64(c.R) + 0.587*float64(c.G) + 0.114*float64(c.B)) / 255
			k := lum * lum * (3 - 2*lum)
			r := uint8(10*(1-k) + float64(body.R)*k)
			g := uint8(22*(1-k) + float64(body.G)*k)
			b := uint8(42*(1-k) + float64(body.B)*k)
			dst.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: c.A})
		}
	}
	return dst
}

// systemCursorBitmap 把当前系统箭头光标复制成 RGBA；优先用颜色位图的 alpha，
// 老式光标没有 alpha 时用 AND mask（1 = 透明）。
func systemCursorBitmap() (*image.RGBA, int32, int32, error) {
	hcur, _, e := procLoadCursorW.Call(0, uintptr(idcArrow))
	if hcur == 0 {
		return nil, 0, 0, fmt.Errorf("LoadCursorW(IDC_ARROW) 失败：%v", e)
	}
	return iconBitmap(hcur)
}

func iconBitmap(hcur uintptr) (*image.RGBA, int32, int32, error) {
	var info iconInfo
	if r, _, _ := procGetIconInfo.Call(hcur, uintptr(unsafe.Pointer(&info))); r == 0 {
		return nil, 0, 0, fmt.Errorf("GetIconInfo 失败")
	}
	if info.hbmColor == 0 {
		if info.hbmMask != 0 {
			procDeleteObject.Call(info.hbmMask)
		}
		return nil, 0, 0, fmt.Errorf("系统光标没有颜色位图")
	}
	defer procDeleteObject.Call(info.hbmColor)
	if info.hbmMask != 0 {
		defer procDeleteObject.Call(info.hbmMask)
	}

	var bm gdiBitmap
	if r, _, _ := procGetObjectW.Call(info.hbmColor, unsafe.Sizeof(bm), uintptr(unsafe.Pointer(&bm))); r == 0 {
		return nil, 0, 0, fmt.Errorf("GetObject(光标位图) 失败")
	}
	w, h := int(bm.Width), int(bm.Height)
	if w <= 0 || h <= 0 || w > 128 || h > 128 {
		return nil, 0, 0, fmt.Errorf("系统光标尺寸异常：%dx%d", w, h)
	}

	screen, _, _ := procGetDC.Call(0)
	if screen == 0 {
		return nil, 0, 0, fmt.Errorf("GetDC 失败")
	}
	defer procReleaseDC.Call(0, screen)

	colorBI := bitmapInfo{Header: bitmapInfoHeader{
		Size: uint32(unsafe.Sizeof(bitmapInfoHeader{})), Width: int32(w), Height: -int32(h),
		Planes: 1, BitCount: 32, Compression: biRGB,
	}}
	colorBuf := make([]byte, w*h*4)
	if got, _, _ := procGetDIBits.Call(screen, info.hbmColor, 0, uintptr(h),
		uintptr(unsafe.Pointer(&colorBuf[0])), uintptr(unsafe.Pointer(&colorBI)), 0); got == 0 {
		return nil, 0, 0, fmt.Errorf("GetDIBits(颜色) 失败")
	}

	hasAlpha := false
	for i := 0; i < w*h; i++ {
		if colorBuf[i*4+3] != 0 {
			hasAlpha = true
			break
		}
	}
	// 现代光标颜色位图的 alpha 有实际透明/不透明分布时以它为准；全 255 的旧位图才用 mask。
	alphaVaries := false
	if hasAlpha {
		transparent, opaque := false, false
		for i := 0; i < w*h; i++ {
			switch colorBuf[i*4+3] {
			case 0:
				transparent = true
			case 255:
				opaque = true
			}
		}
		alphaVaries = transparent && opaque
	}
	useAlphaOnly := hasAlpha && alphaVaries
	maskStride := 0
	maskBuf := []byte(nil)
	hasMask := false
	if info.hbmMask != 0 {
		// GetDIBits 对 1bpp DDB 需要两色表，直接读 DDB 位更稳；DDB 行序自下而上，读后翻转。
		var maskBM gdiBitmap
		if r, _, _ := procGetObjectW.Call(info.hbmMask, unsafe.Sizeof(maskBM), uintptr(unsafe.Pointer(&maskBM))); r != 0 {
			stride, maskH, maskW := int(maskBM.WidthBytes), int(maskBM.Height), int(maskBM.Width)
			if stride > 0 && maskH == h && maskW == w {
				raw := make([]byte, stride*maskH)
				if copied, _, _ := procGetBitmapBits.Call(info.hbmMask, uintptr(len(raw)), uintptr(unsafe.Pointer(&raw[0]))); copied != 0 {
					maskStride = stride
					maskBuf = make([]byte, stride*h)
					for y := 0; y < h; y++ {
						src := (h - 1 - y) * stride
						copy(maskBuf[y*stride:(y+1)*stride], raw[src:src+stride])
					}
					hasMask = true
				}
			}
		}
	}

	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			i := y*w + x
			r, g, b := colorBuf[i*4+2], colorBuf[i*4+1], colorBuf[i*4+0]
			var a uint8
			maskTransparent := false
			if hasMask {
				bit := (maskBuf[y*maskStride+x/8] >> (7 - uint(x%8))) & 1
				maskTransparent = bit == 1
			}
			switch {
			case useAlphaOnly:
				a = colorBuf[i*4+3]
			case maskTransparent:
				a = 0
			case hasMask:
				a = 255
			default:
				a = 255
			}
			if a == 0 {
				continue
			}
			img.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: a})
		}
	}
	return img, int32(info.xHotspot), int32(info.yHotspot), nil
}

// drawFallbackCursor 只在系统光标取不到时使用：白箭头 + 深色描边 + 阴影。
func drawFallbackCursor(img *image.RGBA) {
	arrow := [][2]float64{
		{0, 0}, {0, 27}, {7, 20.5}, {11.5, 31}, {16, 29}, {11.5, 19}, {20, 19},
	}
	tx, ty := float64(cursorTipX), float64(cursorTipY)
	for y := cursorTipY - 4; y < cursorTipY+38; y++ {
		for x := cursorTipX - 4; x < cursorTipX+28; x++ {
			px, py := float64(x)+0.5, float64(y)+0.5
			d := polygonSignedDistance(px-tx, py-ty, arrow)
			ds := polygonSignedDistance(px-tx-1.6, py-ty-1.9, arrow)
			if cov := clamp01(0.8 - ds); cov > 0 {
				blendPixel(img, x, y, color.RGBA{R: 8, G: 10, B: 16, A: 90}, cov)
			}
			if cov := clamp01(1.5 - math.Abs(d)); cov > 0 {
				blendPixel(img, x, y, color.RGBA{R: 18, G: 22, B: 32, A: 235}, cov)
			}
			if cov := clamp01(-d - 1.5); cov > 0 {
				blendPixel(img, x, y, color.RGBA{R: 248, G: 250, B: 255, A: 255}, cov)
			}
		}
	}
}

func clamp01(v float64) float64 {
	return math.Max(0, math.Min(1, v))
}

func pointSegDistance(px, py, ax, ay, bx, by float64) float64 {
	dx, dy := bx-ax, by-ay
	if dx == 0 && dy == 0 {
		return math.Hypot(px-ax, py-ay)
	}
	t := ((px-ax)*dx + (py-ay)*dy) / (dx*dx + dy*dy)
	t = math.Max(0, math.Min(1, t))
	return math.Hypot(px-(ax+t*dx), py-(ay+t*dy))
}

func polygonSignedDistance(px, py float64, pts [][2]float64) float64 {
	inside := false
	best := math.MaxFloat64
	j := len(pts) - 1
	for i := 0; i < len(pts); i++ {
		ax, ay := pts[i][0], pts[i][1]
		bx, by := pts[j][0], pts[j][1]
		if d := pointSegDistance(px, py, ax, ay, bx, by); d < best {
			best = d
		}
		if (ay > py) != (by > py) && px < (bx-ax)*(py-ay)/(by-ay)+ax {
			inside = !inside
		}
		j = i
	}
	if inside {
		return -best
	}
	return best
}
