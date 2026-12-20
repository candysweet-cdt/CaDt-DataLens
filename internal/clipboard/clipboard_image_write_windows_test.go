//go:build windows

package clipboard

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"testing"
)

// 真实剪贴板的往返测试会覆盖用户当前的剪贴板内容，所以只在显式设置 CADT_CLIPBOARD_TESTS=1 时跑：
//
//	CADT_CLIPBOARD_TESTS=1 go test -run TestSetImage -v ./internal/clipboard

// pngOf 把图片编码成 PNG 字节（SetImage 输入口径的夹具）。
func pngOf(t *testing.T, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func sampleImage() *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, 4, 3))
	for y := 0; y < 3; y++ {
		for x := 0; x < 4; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 60), G: uint8(y * 90), B: 128, A: 255})
		}
	}
	return img
}

func TestSetImageRejectsNonPNGWithoutTouchingClipboard(t *testing.T) {
	if err := SetImage([]byte("not a png")); err == nil {
		t.Fatal("非 PNG 输入应报错")
	}
}

// encodeDIB → decodeDIB 的像素级往返：decodeDIB 只在 Windows 文件里定义，测试放这里
// （布局的字节级校验在平台无关的 clipboard_image_write_test.go）。
func TestEncodeDIBRoundTripsThroughDecodeDIB(t *testing.T) {
	src := sampleImage()
	dib, err := encodeDIB(src)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := decodeDIB(dib)
	if err != nil {
		t.Fatalf("decodeDIB：%v", err)
	}
	if !pixelEqual(src, decoded) {
		t.Fatal("encodeDIB → decodeDIB 往返后像素不一致")
	}
}

func TestSetImageRoundTripsThroughSystemClipboard(t *testing.T) {
	if os.Getenv("CADT_CLIPBOARD_TESTS") == "" {
		t.Skip("跳过真实剪贴板测试（会覆盖当前剪贴板内容；设 CADT_CLIPBOARD_TESTS=1 开启）")
	}
	data := pngOf(t, sampleImage())
	if err := SetImage(data); err != nil {
		t.Fatalf("SetImage：%v", err)
	}
	// 读回优先取注册格式 PNG：字节应原样往返。
	if got, err := ImageDataURL(); err != nil || got != pngDataURL(data) {
		t.Fatalf("剪贴板里的 PNG 与写入的不一致：err %v（长度 %d / %d）", err, len(got), len(pngDataURL(data)))
	}
}
