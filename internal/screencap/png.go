// png.go：把抓到的自下而上 BGRA 帧编码成 PNG（纯函数，可单测）。
//
// 为什么不用未压缩 BMP：一块 2560×1440 的屏 BMP 有 14.75 MB，Wails 的 WebResourceRequested
// 资产管线要把整段字节经 PutByteContent 喂给跨进程的 WebView2，14.75 MB 实测要卡 1 秒以上；
// png.BestSpeed 在各屏并行的抓帧 goroutine 内编码只多花约 0.18 s，产物压到约 4 MB（~3.6 倍），
// 浏览器解码 PNG 也比 14.75 MB 裸字节流快得多，顺带让帧数据脱离复用的 GDI 像素缓冲。
package screencap

import (
	"bytes"
	"fmt"
	"image"
	"image/png"
)

func encodeFramePNG(f Frame) ([]byte, error) {
	if f.Width <= 0 || f.Height <= 0 || int64(f.Width)*int64(f.Height) > maxPixels {
		return nil, fmt.Errorf("帧尺寸无效（%dx%d）", f.Width, f.Height)
	}
	if len(f.Pix) != f.Width*f.Height*4 {
		return nil, fmt.Errorf("像素缓冲与帧尺寸不一致（%dx%d，%d 字节）", f.Width, f.Height, len(f.Pix))
	}
	w, h := f.Width, f.Height
	stride := w * 4
	pix := make([]byte, len(f.Pix))
	// DIB 是底行在前、BGRA；PNG 要顶行在前、RGBA 且不透明（DIB 的第 4 字节未定义，不能当 alpha）。
	for y := 0; y < h; y++ {
		src := f.Pix[(h-1-y)*stride : (h-y)*stride]
		dst := pix[y*stride : (y+1)*stride]
		for x := 0; x < w; x++ {
			s := x * 4
			dst[s], dst[s+1], dst[s+2], dst[s+3] = src[s+2], src[s+1], src[s], 255
		}
	}
	img := &image.NRGBA{Pix: pix, Stride: stride, Rect: image.Rect(0, 0, w, h)}
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, img); err != nil {
		return nil, fmt.Errorf("编码 PNG 失败：%w", err)
	}
	return buf.Bytes(), nil
}
