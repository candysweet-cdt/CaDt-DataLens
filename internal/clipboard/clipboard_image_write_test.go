package clipboard

import (
	"encoding/binary"
	"image"
	"image/color"
	"testing"
)

// TestEncodeDIBHeaderAndRowOrder 按字节校验 CF_DIB 的布局（平台无关）。与 decodeDIB 的像素级
// 往返在 clipboard_image_write_windows_test.go：decodeDIB 只在 Windows 文件里定义，而交叉编译
// 会把无构建标签的测试文件一并编过。
func TestEncodeDIBHeaderAndRowOrder(t *testing.T) {
	for _, tc := range []struct {
		name string
		w, h int
	}{
		{"1x1", 1, 1},
		{"3x2", 3, 2},
		{"奇数宽 5x3", 5, 3},
	} {
		src := image.NewNRGBA(image.Rect(0, 0, tc.w, tc.h))
		for y := 0; y < tc.h; y++ {
			for x := 0; x < tc.w; x++ {
				src.SetNRGBA(x, y, color.NRGBA{R: uint8(x*40 + 1), G: uint8(y*70 + 2), B: uint8(x*y + 3), A: 255})
			}
		}
		dib, err := encodeDIB(src)
		if err != nil {
			t.Fatalf("%s：%v", tc.name, err)
		}
		// 头：40 字节 BITMAPINFOHEADER，32 位 BI_RGB，自下而上，行距 = 宽×4。
		stride := tc.w * 4
		if len(dib) != 40+stride*tc.h ||
			binary.LittleEndian.Uint32(dib[0:]) != 40 ||
			int(binary.LittleEndian.Uint32(dib[4:])) != tc.w ||
			int(binary.LittleEndian.Uint32(dib[8:])) != tc.h ||
			binary.LittleEndian.Uint16(dib[12:]) != 1 ||
			binary.LittleEndian.Uint16(dib[14:]) != 32 ||
			binary.LittleEndian.Uint32(dib[16:]) != 0 {
			t.Fatalf("%s：DIB 头不对：% x", tc.name, dib[:40])
		}
		// 缓冲的第一行像素是图片最下面一行：图片左上角 (1,2,3) 落在缓冲末行。
		lastRow := dib[40+stride*(tc.h-1):]
		if lastRow[0] != 3 || lastRow[1] != 2 || lastRow[2] != 1 || lastRow[3] != 0 {
			t.Fatalf("%s：缓冲末行应是图片首行像素的 BGRx，实际 % x", tc.name, lastRow[:4])
		}
	}
}

func TestEncodeDIBFlattensAlphaIntoStraightColor(t *testing.T) {
	// CF_DIB 不携带 alpha：半透明红按直通色写出（反预乘），全透明像素为 0。
	src := image.NewNRGBA(image.Rect(0, 0, 2, 1))
	src.SetNRGBA(0, 0, color.NRGBA{R: 200, G: 40, B: 10, A: 128})
	src.SetNRGBA(1, 0, color.NRGBA{R: 250, G: 250, B: 250, A: 0})
	dib, err := encodeDIB(src)
	if err != nil {
		t.Fatal(err)
	}
	px := dib[40:]
	if px[0] != 10 || px[1] != 40 || px[2] != 200 || px[3] != 0 {
		t.Fatalf("半透明像素应反预乘成直通色 BGRx：实际 % x", px[:4])
	}
	if px[4] != 0 || px[5] != 0 || px[6] != 0 || px[7] != 0 {
		t.Fatalf("全透明像素应为 0：实际 % x", px[4:8])
	}
}

func TestEncodeDIBRejectsEmptyImage(t *testing.T) {
	if _, err := encodeDIB(image.NewNRGBA(image.Rect(0, 0, 0, 5))); err == nil {
		t.Fatal("零宽图片应报错")
	}
}

func pixelEqual(a, b image.Image) bool {
	ab, bb := a.Bounds(), b.Bounds()
	if ab.Size() != bb.Size() {
		return false
	}
	for y := 0; y < ab.Dy(); y++ {
		for x := 0; x < ab.Dx(); x++ {
			r1, g1, b1, a1 := a.At(ab.Min.X+x, ab.Min.Y+y).RGBA()
			r2, g2, b2, a2 := b.At(bb.Min.X+x, bb.Min.Y+y).RGBA()
			if r1 != r2 || g1 != g2 || b1 != b2 || a1 != a2 {
				return false
			}
		}
	}
	return true
}
