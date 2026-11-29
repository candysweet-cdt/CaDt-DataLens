package imageinfo

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeTestFile(t *testing.T, name string, data []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("写入测试文件失败: %v", err)
	}
	return path
}

// ---- 合成图片头 ----

func pngHeader(w, h uint32) []byte {
	var b bytes.Buffer
	b.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'})
	b.Write([]byte{0, 0, 0, 13})
	b.Write([]byte("IHDR"))
	var quad [4]byte
	binary.BigEndian.PutUint32(quad[:], w)
	b.Write(quad[:])
	binary.BigEndian.PutUint32(quad[:], h)
	b.Write(quad[:])
	b.WriteByte(8) // bit depth
	b.WriteByte(6) // color type RGBA
	b.Write([]byte{0, 0, 0})
	return b.Bytes()
}

func gifHeader(w, h uint16) []byte {
	var b bytes.Buffer
	b.WriteString("GIF89a")
	var pair [2]byte
	binary.LittleEndian.PutUint16(pair[:], w)
	b.Write(pair[:])
	binary.LittleEndian.PutUint16(pair[:], h)
	b.Write(pair[:])
	b.WriteByte(0)              // 全局色表标志关闭
	b.Write([]byte{0xF9, 0x04}) // 假装一个图形控制扩展
	return b.Bytes()
}

func bmpHeader(w, h uint32) []byte {
	var b bytes.Buffer
	b.WriteString("BM")
	b.Write([]byte{0, 0, 0, 0})  // 文件大小占位
	b.Write([]byte{0, 0, 0, 0})  // 保留
	b.Write([]byte{54, 0, 0, 0}) // 像素数据偏移
	b.Write([]byte{40, 0, 0, 0}) // DIB 头 40 字节
	var quad [4]byte
	binary.LittleEndian.PutUint32(quad[:], w)
	b.Write(quad[:])
	binary.LittleEndian.PutUint32(quad[:], h)
	b.Write(quad[:])
	return b.Bytes()
}

func webpLHeader(w, h uint16) []byte {
	var b bytes.Buffer
	b.WriteString("RIFF")
	size := 22
	b.Write([]byte{byte(size), 0, 0, 0})
	b.WriteString("WEBP")
	b.WriteString("VP8L")
	b.Write([]byte{6, 0, 0, 0})
	b.WriteByte(0x2F)
	// 14bit w-1 与 14bit h-1 打包进 4 字节（LE）
	bits := uint32(w-1) | uint32(h-1)<<14
	b.WriteByte(byte(bits))
	b.WriteByte(byte(bits >> 8))
	b.WriteByte(byte(bits >> 16))
	b.WriteByte(byte(bits >> 24))
	return b.Bytes()
}

func jpegSof0(w, h uint16) []byte {
	var b bytes.Buffer
	b.Write([]byte{0xFF, 0xD8, 0xFF})
	// APP0 JFIF：段长 0x0010 = FF E0 之后的 16 字节（长度 2 + JFIF\0 5 + 版本 2 + 单位 1 + 密度 4 + 缩略图 2）
	b.Write([]byte{0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0})
	b.Write([]byte{0xFF, 0xC0}) // SOF0
	segLen := uint16(11)        // 长度 2 + 精度 1 + 高 2 + 宽 2 + 分量数 1 + 分量描述 3
	b.Write([]byte{byte(segLen >> 8), byte(segLen)})
	b.WriteByte(8) // 精度
	b.Write([]byte{byte(h >> 8), byte(h)})
	b.Write([]byte{byte(w >> 8), byte(w)})
	b.WriteByte(3)              // 分量数
	b.Write([]byte{1, 0x22, 0}) // 分量描述补齐段长（语义不参与尺寸解析）
	return b.Bytes()
}

// tiffWriter：TIFF 块构造器（默认小端 II，be=true 走大端 MM），支持先写占位后回填偏移。
type tiffWriter struct {
	data []byte
	be   bool
}

func (t *tiffWriter) u16(v uint16) {
	if t.be {
		t.data = append(t.data, byte(v>>8), byte(v))
		return
	}
	t.data = append(t.data, byte(v), byte(v>>8))
}

func (t *tiffWriter) u32(v uint32) {
	if t.be {
		t.data = append(t.data, byte(v>>24), byte(v>>16), byte(v>>8), byte(v))
		return
	}
	t.data = append(t.data, byte(v), byte(v>>8), byte(v>>16), byte(v>>24))
}

func (t *tiffWriter) patch32(off uint32, v uint32) {
	if t.be {
		binary.BigEndian.PutUint32(t.data[off:], v)
		return
	}
	binary.LittleEndian.PutUint32(t.data[off:], v)
}

func (t *tiffWriter) entry(tag, typ uint16, count uint32, inline []byte, offset uint32) uint32 {
	t.u16(tag)
	t.u16(typ)
	t.u32(count)
	pos := uint32(len(t.data))
	if inline != nil {
		var field [4]byte
		copy(field[:], inline)
		t.data = append(t.data, field[:]...)
	} else {
		t.u32(offset)
	}
	return pos
}

func (t *tiffWriter) str(s string) uint32 {
	off := uint32(len(t.data))
	t.data = append(t.data, s...)
	t.data = append(t.data, 0)
	return off
}

func (t *tiffWriter) rationals(pairs ...[2]uint32) uint32 {
	off := uint32(len(t.data))
	for _, p := range pairs {
		t.u32(p[0])
		t.u32(p[1])
	}
	return off
}

// buildExifTiff 构造一份带完整 IFD0 + Exif 子 IFD + GPS 子 IFD 的小端 TIFF 块。
func buildExifTiff() []byte {
	t := &tiffWriter{data: []byte{'I', 'I', 0x2A, 0x00}}
	t.u32(8) // 第一个 IFD 在 TIFF 头后 8 字节

	// —— IFD0（5 条目：Make / Model / Orientation / ExifIFD 指针 / GPSIFD 指针）——
	ifd0At := len(t.data)
	t.u16(5)
	patchMake := t.entry(tagMake, 2, 6, nil, 0)    // ASCII "Canon\0"
	patchModel := t.entry(tagModel, 2, 13, nil, 0) // ASCII "Canon EOS R6\0"
	t.entry(tagOrientation, 3, 1, []byte{0x06, 0x00}, 0)
	patchExifPtr := t.entry(tagExifIFD, 4, 1, nil, 0)
	patchGpsPtr := t.entry(tagGPSIFD, 4, 1, nil, 0)
	t.u32(0) // next IFD = 0

	offMake := t.str("Canon")
	offModel := t.str("Canon EOS R6")

	// —— Exif 子 IFD（6 条目）——
	exifAt := len(t.data)
	t.u16(6)
	patchTaken := t.entry(tagDateTimeOrig, 2, 20, nil, 0)
	patchExposure := t.entry(tagExposureTime, 5, 1, nil, 0)
	patchFNumber := t.entry(tagFNumber, 5, 1, nil, 0)
	t.entry(tagISO, 3, 1, []byte{0x40, 0x06}, 0) // ISO 1600
	patchFocal := t.entry(tagFocalLength, 5, 1, nil, 0)
	patchLens := t.entry(tagLensModel, 2, 13, nil, 0)
	t.u32(0)

	offTaken := t.str("2024:11:29 10:20:00")
	offExposure := t.rationals([2]uint32{1, 250})
	offFNumber := t.rationals([2]uint32{28, 10})
	offFocal := t.rationals([2]uint32{35, 1})
	offLens := t.str("RF24-70 F2.8")

	// —— GPS 子 IFD（4 条目）——
	gpsAt := len(t.data)
	t.u16(4)
	t.entry(tagGPSLatRef, 2, 2, []byte{'N', 0}, 0)
	patchLat := t.entry(tagGPSLat, 5, 3, nil, 0)
	t.entry(tagGPSLngRef, 2, 2, []byte{'E', 0}, 0)
	patchLng := t.entry(tagGPSLng, 5, 3, nil, 0)
	t.u32(0)

	offLat := t.rationals([2]uint32{39, 1}, [2]uint32{54, 1}, [2]uint32{30, 1})
	offLng := t.rationals([2]uint32{116, 1}, [2]uint32{23, 1}, [2]uint32{18, 1})

	t.patch32(patchMake, offMake)
	t.patch32(patchModel, offModel)
	t.patch32(patchExifPtr, uint32(exifAt))
	t.patch32(patchGpsPtr, uint32(gpsAt))
	t.patch32(patchTaken, offTaken)
	t.patch32(patchExposure, offExposure)
	t.patch32(patchFNumber, offFNumber)
	t.patch32(patchFocal, offFocal)
	t.patch32(patchLens, offLens)
	t.patch32(patchLat, offLat)
	t.patch32(patchLng, offLng)
	void(ifd0At)
	return t.data
}

func void(...any) {}

func jpegWithExif() []byte {
	header := jpegSof0(6000, 4000)
	tiff := buildExifTiff()
	// APP1 包装：FF E1 + 段长（含长度字段自身）+ "Exif" + TIFF 块
	segLen := 2 + 6 + len(tiff)
	seg := []byte{0xFF, 0xE1, byte(segLen >> 8), byte(segLen)}
	seg = append(seg, []byte("Exif\x00\x00")...)
	seg = append(seg, tiff...)
	return append(header, seg...)
}

// ---- 基础信息（六格式尺寸解析） ----

func TestSniffBasicFormats(t *testing.T) {
	cases := []struct {
		name   string
		data   []byte
		format string
		w, h   int
	}{
		{"PNG", pngHeader(1920, 1080), "png", 1920, 1080},
		{"GIF", gifHeader(200, 100), "gif", 200, 100},
		{"BMP", bmpHeader(300, 200), "bmp", 300, 200},
		{"WebP-无损", webpLHeader(320, 240), "webp", 320, 240},
		{"JPEG-SOF0", jpegSof0(6000, 4000), "jpeg", 6000, 4000},
		{"JPEG-渐进式SOF2", func() []byte {
			base := jpegSof0(100, 80)
			base[5] = 0xC2 // 把 APP0 长度字节位改成... 直接构造 SOF2：FF C2
			out := []byte{0xFF, 0xD8, 0xFF, 0xC2, 0x00, 0x0B, 8, 0, 80, 0, 100, 3, 0}
			return out
		}(), "jpeg", 100, 80},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			format, w, h := sniff(tc.data)
			if format != tc.format {
				t.Fatalf("format = %s，应 %s", format, tc.format)
			}
			if w != tc.w || h != tc.h {
				t.Fatalf("尺寸 %dx%d，应 %dx%d", w, h, tc.w, tc.h)
			}
		})
	}
}

func TestSniffUnknownAndGarbage(t *testing.T) {
	if format, _, _ := sniff([]byte("this is plain text, definitely not an image")); format != "" {
		t.Errorf("纯文本应判 unknown，得到 %s", format)
	}
	if format, _, _ := sniff(nil); format != "" {
		t.Errorf("空数据应判 unknown，得到 %s", format)
	}
	// 半截 JPEG：不 panic，尺寸 0
	format, w, h := sniff([]byte{0xFF, 0xD8, 0xFF})
	if format != "jpeg" || w != 0 || h != 0 {
		t.Errorf("半截 JPEG = %s %dx%d", format, w, h)
	}
}

// ---- ReadImageInfo 端到端（落盘文件） ----

func TestReadImageInfoPng(t *testing.T) {
	path := writeTestFile(t, "a.png", pngHeader(800, 600))
	info, err := (&Service{}).ReadImageInfo(path)
	if err != nil {
		t.Fatalf("ReadImageInfo 失败: %v", err)
	}
	if info.Format != "png" || info.Width != 800 || info.Height != 600 {
		t.Errorf("基础信息不符: %+v", info)
	}
	if info.Size != 29 {
		t.Errorf("Size = %d，应 29", info.Size)
	}
	if info.ModTime == "" {
		t.Error("ModTime 不应为空")
	}
	if info.Camera != "" || info.HasGps {
		t.Errorf("PNG 不应带 EXIF: camera=%q gps=%v", info.Camera, info.HasGps)
	}
}

func TestReadImageInfoJpegExif(t *testing.T) {
	path := writeTestFile(t, "photo.jpg", jpegWithExif())
	info, err := (&Service{}).ReadImageInfo(path)
	if err != nil {
		t.Fatalf("ReadImageInfo 失败: %v", err)
	}
	if info.Format != "jpeg" || info.Width != 6000 || info.Height != 4000 {
		t.Fatalf("基础信息不符: %+v", info)
	}
	if info.Camera != "Canon EOS R6" { // Model 已含 Make → 不重复拼接
		t.Errorf("Camera = %q", info.Camera)
	}
	if info.Lens != "RF24-70 F2.8" {
		t.Errorf("Lens = %q", info.Lens)
	}
	if info.TakenAt != "2024:11:29 10:20:00" {
		t.Errorf("TakenAt = %q", info.TakenAt)
	}
	if info.Orientation != 6 {
		t.Errorf("Orientation = %d，应 6", info.Orientation)
	}
	if info.Exposure != "1/250s" {
		t.Errorf("Exposure = %q", info.Exposure)
	}
	if info.FNumber != "f/2.8" {
		t.Errorf("FNumber = %q", info.FNumber)
	}
	if info.ISO != 1600 {
		t.Errorf("ISO = %d", info.ISO)
	}
	if info.FocalLength != "35mm" {
		t.Errorf("FocalLength = %q", info.FocalLength)
	}
	if !info.HasGps {
		t.Fatal("HasGps 应为 true")
	}
	// 隐私口径：度分摘要，不含秒级精确坐标
	if info.GpsSummary != "N39°54′ E116°23′" {
		t.Errorf("GpsSummary = %q", info.GpsSummary)
	}
}

func TestReadImageInfoTiffLE(t *testing.T) {
	// 小端 TIFF：IFD0 直接带尺寸与 Make / Orientation
	tw := &tiffWriter{data: []byte{'I', 'I', 0x2A, 0x00}}
	tw.u32(8)
	tw.u16(4)
	patchMake := tw.entry(tagMake, 2, 5, nil, 0)
	tw.entry(tagImageWidth, 3, 1, []byte{0x20, 0x00}, 0)  // 32
	tw.entry(tagImageLength, 3, 1, []byte{0x10, 0x00}, 0) // 16
	tw.entry(tagOrientation, 3, 1, []byte{0x01, 0x00}, 0)
	tw.u32(0)
	offMake := tw.str("Acme")
	tw.patch32(patchMake, offMake)

	path := writeTestFile(t, "sample.tiff", tw.data)
	info, err := (&Service{}).ReadImageInfo(path)
	if err != nil {
		t.Fatalf("ReadImageInfo 失败: %v", err)
	}
	if info.Format != "tiff" || info.Width != 32 || info.Height != 16 {
		t.Fatalf("基础信息不符: %+v", info)
	}
	if info.Camera != "Acme" || info.Orientation != 1 {
		t.Errorf("EXIF 不符: camera=%q orientation=%d", info.Camera, info.Orientation)
	}
	if info.HasGps {
		t.Error("无 GPS 子 IFD 时 HasGps 应为 false")
	}
}

func TestReadImageInfoErrors(t *testing.T) {
	svc := &Service{}
	dir := t.TempDir()

	if _, err := svc.ReadImageInfo(filepath.Join(dir, "missing.png")); err == nil {
		t.Error("文件不存在应报错")
	}
	if _, err := svc.ReadImageInfo(dir); err == nil {
		t.Error("目录应报错")
	}
	if _, err := svc.ReadImageInfo(""); err == nil {
		t.Error("空路径应报错")
	}
	path := writeTestFile(t, "text.txt", []byte("hello, not an image"))
	if _, err := svc.ReadImageInfo(path); err == nil {
		t.Error("非图片内容应报错")
	} else if !strings.Contains(err.Error(), "不是可识别的图片格式") {
		t.Errorf("错误信息应可读: %v", err)
	}
	// 半截 JPEG（有头无段）：不报错也不 panic，尺寸 0
	partial := writeTestFile(t, "partial.jpg", []byte{0xFF, 0xD8, 0xFF, 0xE0})
	if info, err := svc.ReadImageInfo(partial); err != nil {
		t.Errorf("半截 JPEG 不应报错: %v", err)
	} else if info.Width != 0 || info.Height != 0 {
		t.Errorf("半截 JPEG 尺寸应为 0: %dx%d", info.Width, info.Height)
	}
}

// ---- 审查补测：MM 字节序 / BMP 变体 / 对抗性 IFD / GPS 半边 ----

func TestReadImageInfoTiffBE(t *testing.T) {
	// 大端（MM）：iPhone 等大量相机 EXIF 是这个字节序——原实现魔数写死小端整块失效（审查 P1）
	tw := &tiffWriter{data: []byte{'M', 'M', 0x00, 0x2A}, be: true}
	tw.u32(8)
	tw.u16(4)
	patchMake := tw.entry(tagMake, 2, 5, nil, 0)
	tw.entry(tagImageWidth, 3, 1, []byte{0x00, 0x20}, 0)  // BE SHORT 32
	tw.entry(tagImageLength, 3, 1, []byte{0x00, 0x10}, 0) // 16
	tw.entry(tagOrientation, 3, 1, []byte{0x00, 0x06}, 0) // BE SHORT 6
	tw.u32(0)
	offMake := tw.str("Acme")
	tw.patch32(patchMake, offMake)

	path := writeTestFile(t, "be.tiff", tw.data)
	info, err := (&Service{}).ReadImageInfo(path)
	if err != nil {
		t.Fatalf("ReadImageInfo 失败: %v", err)
	}
	if info.Format != "tiff" || info.Width != 32 || info.Height != 16 {
		t.Fatalf("大端基础信息不符: %+v", info)
	}
	if info.Camera != "Acme" || info.Orientation != 6 {
		t.Errorf("大端 EXIF 不符: camera=%q orientation=%d", info.Camera, info.Orientation)
	}
}

func jpegWithBEExif() []byte {
	header := jpegSof0(1000, 500)
	tw := &tiffWriter{data: []byte{'M', 'M', 0x00, 0x2A}, be: true}
	tw.u32(8)
	tw.u16(2)
	patchMake := tw.entry(tagMake, 2, 6, nil, 0)
	tw.entry(tagOrientation, 3, 1, []byte{0x00, 0x01}, 0)
	tw.u32(0)
	offMake := tw.str("Canon")
	tw.patch32(patchMake, offMake)

	segLen := 2 + 6 + len(tw.data)
	seg := []byte{0xFF, 0xE1, byte(segLen >> 8), byte(segLen)}
	seg = append(seg, []byte("Exif")...)
	seg = append(seg, 0x00, 0x00)
	seg = append(seg, tw.data...)
	return append(header, seg...)
}

func TestReadImageInfoJpegBEExif(t *testing.T) {
	path := writeTestFile(t, "be-photo.jpg", jpegWithBEExif())
	info, err := (&Service{}).ReadImageInfo(path)
	if err != nil {
		t.Fatalf("ReadImageInfo 失败: %v", err)
	}
	if info.Format != "jpeg" || info.Width != 1000 || info.Height != 500 {
		t.Fatalf("基础信息不符: %+v", info)
	}
	if info.Camera != "Canon" {
		t.Errorf("大端 EXIF Camera = %q，应 Canon", info.Camera)
	}
	if info.Orientation != 1 {
		t.Errorf("大端 EXIF Orientation = %d，应 1", info.Orientation)
	}
}

func bmpCoreHeader(w, h uint16) []byte {
	// OS/2 BITMAPCOREHEADER：DIB 头 12 字节，宽高 u16
	var b bytes.Buffer
	b.WriteString("BM")
	b.Write([]byte{0, 0, 0, 0})
	b.Write([]byte{0, 0, 0, 0})
	b.Write([]byte{14, 0, 0, 0})
	b.Write([]byte{12, 0, 0, 0})
	b.Write([]byte{byte(w), byte(w >> 8)}) // width u16 @18
	b.Write([]byte{byte(h), byte(h >> 8)}) // height u16 @20
	b.Write([]byte{1, 0, 24, 0})           // planes + bitcount
	return b.Bytes()
}

func TestSniffBmpVariants(t *testing.T) {
	// OS/2 COREHEADER：u16 宽高（原实现固定按 INFOHEADER u32 读会读出垃圾，审查 P2）
	format, w, h := sniff(bmpCoreHeader(320, 240))
	if format != "bmp" || w != 320 || h != 240 {
		t.Errorf("COREHEADER = %s %dx%d，应 bmp 320x240", format, w, h)
	}
	// top-down INFOHEADER：height 是有符号 int32，负值取绝对值（原实现按 uint32 报 42 亿，审查 P1）
	info := bmpHeader(300, 200)
	binary.LittleEndian.PutUint32(info[22:26], 0xFFFFFF38) // -200
	format, w, h = sniff(info)
	if format != "bmp" || w != 300 || h != 200 {
		t.Errorf("top-down BMP = %s %dx%d，应 bmp 300x200", format, w, h)
	}
}

func TestTiffAdversarialIFD(t *testing.T) {
	// IFD0：值偏移全部越界 + next 指回自身（环）——不 panic、不越界读、尺寸安全为 0
	tw := &tiffWriter{data: []byte{'I', 'I', 0x2A, 0x00}}
	tw.u32(8)
	ifd0 := uint32(len(tw.data))
	tw.u16(3)
	for i := 0; i < 3; i++ {
		// count=2（8 字节 > 4）强制走偏移分支：偏移 0xFFFFFFFF 越界应被跳过；
		// count=1 的 LONG 按规范是内联值（字段本身即值），不走偏移
		tw.entry(uint16(0x0100+i), 4, 2, nil, 0xFFFFFFFF)
	}
	tw.u32(ifd0) // next = 自身 → 环

	format, w, h := sniff(tw.data)
	if format != "tiff" {
		t.Fatalf("format = %s", format)
	}
	if w != 0 || h != 0 {
		t.Errorf("越界值偏移应得 0 尺寸: %dx%d", w, h)
	}
	path := writeTestFile(t, "adversarial.tiff", tw.data)
	if _, err := (&Service{}).ReadImageInfo(path); err != nil {
		t.Fatalf("对抗性 IFD 不应报错: %v", err)
	}
}

func TestGpsHalfValidNotReported(t *testing.T) {
	// 纬度分母全 0（NaN）+ 经度正常：HasGps 应为 false，不给带前导空格的半条摘要（审查 P2）
	tw := &tiffWriter{data: []byte{'I', 'I', 0x2A, 0x00}}
	tw.u32(8)
	tw.u16(1)
	patchGps := tw.entry(tagGPSIFD, 4, 1, nil, 0)
	tw.u32(0)
	gpsAt := len(tw.data)
	tw.u16(4)
	tw.entry(tagGPSLatRef, 2, 2, []byte{'N', 0}, 0)
	patchLat := tw.entry(tagGPSLat, 5, 3, nil, 0)
	tw.entry(tagGPSLngRef, 2, 2, []byte{'E', 0}, 0)
	patchLng := tw.entry(tagGPSLng, 5, 3, nil, 0)
	tw.u32(0)
	offLat := tw.rationals([2]uint32{1, 0}, [2]uint32{0, 0}, [2]uint32{0, 0}) // 分母全 0
	offLng := tw.rationals([2]uint32{116, 1}, [2]uint32{23, 1}, [2]uint32{18, 1})
	tw.patch32(patchGps, uint32(gpsAt))
	tw.patch32(patchLat, offLat)
	tw.patch32(patchLng, offLng)

	path := writeTestFile(t, "gps-half.tif", tw.data)
	info, err := (&Service{}).ReadImageInfo(path)
	if err != nil {
		t.Fatalf("ReadImageInfo 失败: %v", err)
	}
	if info.HasGps {
		t.Errorf("半边 GPS 不应置 HasGps，summary = %q", info.GpsSummary)
	}
}
