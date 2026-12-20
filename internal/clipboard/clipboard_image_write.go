package clipboard

// clipboard_image_write.go：把图片写进系统剪贴板的数据层（无 build tag，可单测）。
// PNG → CF_DIB 的字节拼装在这里，Win32 开合剪贴板在 clipboard_image_write_windows.go。

import (
	"encoding/binary"
	"fmt"
	"image"
)

// encodeDIB 把图片拼成 CF_DIB 的字节流：BITMAPINFOHEADER + 自下而上的 32 位 BGRx 像素。
// 它是 decodeDIB 的逆：32 位 BI_RGB 的第 4 字节恒为 0（保留位），读取方按不透明处理。
// CF_DIB 不携带 alpha：image.Image 的 RGBA() 给的是预乘值，这里反预乘回直通色再写出，
// 全透明像素写 0。要保留 alpha 的是同一次写入里的「PNG」注册格式，不是它。
func encodeDIB(img image.Image) ([]byte, error) {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil, fmt.Errorf("图片尺寸无效（%dx%d）", w, h)
	}
	stride := w * 4
	out := make([]byte, 40+stride*h)
	binary.LittleEndian.PutUint32(out[0:], 40)
	binary.LittleEndian.PutUint32(out[4:], uint32(w))
	binary.LittleEndian.PutUint32(out[8:], uint32(h)) // 正数 = 自下而上
	binary.LittleEndian.PutUint16(out[12:], 1)        // biPlanes
	binary.LittleEndian.PutUint16(out[14:], 32)       // biBitCount
	binary.LittleEndian.PutUint32(out[20:], uint32(stride*h))
	for y := 0; y < h; y++ {
		row := out[40+(h-1-y)*stride:]
		for x := 0; x < w; x++ {
			r, g, bl, a := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
			if a == 0 {
				r, g, bl = 0, 0, 0
			} else if a != 0xffff {
				// image.Image 的 RGBA() 是预乘 alpha；CF_DIB 要直通色。
				r, g, bl = r*0xffff/a, g*0xffff/a, bl*0xffff/a
			}
			i := x * 4
			row[i], row[i+1], row[i+2], row[i+3] = byte(bl>>8), byte(g>>8), byte(r>>8), 0
		}
	}
	return out, nil
}
