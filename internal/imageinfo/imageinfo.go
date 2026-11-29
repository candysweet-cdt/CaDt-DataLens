// Package imageinfo：图片基础信息 + 有限 EXIF 解析（候选功能路线图 §4.6）。
//
// 纯引擎包：不 import main、不碰 Wails。只依赖标准库——不用第三方 EXIF 库（体积第一约束），
// 自己走 JPEG 段结构 + TIFF IFD（EXIF 本质是 TIFF 子集，一个走读器两种格式共用）。
//
// 口径（路线图 §4.6 验收）：
//   - 基础信息（格式 / 像素 / 字节 / 修改时间）支持 JPEG / PNG / GIF / WebP / BMP / TIFF；
//   - 相机 / 镜头 / 拍摄时间 / Orientation / 曝光等 EXIF 只对 JPEG / TIFF 提供，无则留空（前端显示「无」）；
//   - GPS 只给「有 / 无 + 度分摘要」，不给秒级精确坐标（隐私口径）；
//   - Orientation 只报告不旋转（前端不做二次旋转）；
//   - 损坏 / 半截文件返回明确错误，绝不 panic——所有越界读取都过 bounds-checked 读取器。
//
// 偏移基准：TIFF/EXIF 里的所有偏移都是**相对 TIFF 头**的；reader 统一收相对偏移、内部
// 加 base 换算成文件绝对偏移，JPEG APP1 与裸 TIFF 文件两种形态同一段代码。
package imageinfo

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"os"
	"strings"
)

// Service 只放需要暴露给前端的导出方法（服务化嵌入约定）。
type Service struct{}

// Info 是 ReadImageInfo 的返回形状。
type Info struct {
	Format      string `json:"format"` // jpeg/png/gif/webp/bmp/tiff
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	Size        int64  `json:"size"`
	ModTime     string `json:"modTime"`               // 本地时区 YYYY-MM-DD HH:mm:ss
	Camera      string `json:"camera,omitempty"`      // Make + Model
	Lens        string `json:"lens,omitempty"`        // LensModel
	TakenAt     string `json:"takenAt,omitempty"`     // DateTimeOriginal（EXIF 原文格式）
	Orientation int    `json:"orientation,omitempty"` // 1–8，只报告不旋转
	Exposure    string `json:"exposure,omitempty"`    // 1/250s
	FNumber     string `json:"fNumber,omitempty"`     // f/2.8
	ISO         int    `json:"iso,omitempty"`
	FocalLength string `json:"focalLength,omitempty"` // 28mm
	HasGps      bool   `json:"hasGps"`
	GpsSummary  string `json:"gpsSummary,omitempty"` // 度分摘要（不含精确坐标）
}

// exifReadLimit：文件不超过该值时整读入内存走 EXIF（32MB 与应用 imagePreviewLimit 同档口径）；
// 超过只读头部，EXIF 跳过——大图整读换 EXIF 不划算。
const exifReadLimit = 32 << 20

// headerReadLimit：超大文件只读的头部字节数。
const headerReadLimit = 512 << 10

func (s *Service) ReadImageInfo(path string) (*Info, error) {
	cleanPath := strings.TrimSpace(path)
	if cleanPath == "" {
		return nil, fmt.Errorf("路径为空")
	}
	stat, err := os.Stat(cleanPath)
	if err != nil {
		return nil, fmt.Errorf("无法读取文件 %s: %w", cleanPath, err)
	}
	if stat.IsDir() {
		return nil, fmt.Errorf("%s 是目录，仅支持图片文件", cleanPath)
	}
	info := &Info{
		Size:    stat.Size(),
		ModTime: stat.ModTime().Format("2006-01-02 15:04:05"),
	}
	readLimit := headerReadLimit
	if stat.Size() <= exifReadLimit {
		readLimit = int(stat.Size())
	}
	data, err := readHead(cleanPath, readLimit)
	if err != nil {
		return nil, err
	}
	info.Format, info.Width, info.Height = sniff(data)
	if info.Format == "" {
		return nil, fmt.Errorf("不是可识别的图片格式（支持 JPEG / PNG / GIF / WebP / BMP / TIFF）")
	}
	if info.Format == "jpeg" || info.Format == "tiff" {
		applyExif(info, data)
	}
	return info, nil
}

// readHead 只读文件前 limit 字节（损坏 / 半截文件在此得到明确错误）。
// io.ReadFull 对抗合法短读（审查发现：单次 Read 不保证读满，短读会静默截断 EXIF）。
func readHead(path string, limit int) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("无法打开文件 %s: %w", path, err)
	}
	defer file.Close() //nolint:errcheck // 只读句柄，关闭失败无数据影响
	buf := make([]byte, limit)
	n, err := io.ReadFull(file, buf)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, fmt.Errorf("读取文件失败: %w", err)
	}
	return buf[:n], nil
}

// sniff 判格式并解出像素尺寸。无法识别返回空格式串。
func sniff(data []byte) (format string, width int, height int) {
	switch {
	case len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		format = "jpeg"
		width, height = jpegDimensions(data)
	case len(data) >= 24 && bytes.HasPrefix(data, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}):
		format = "png"
		width = int(binary.BigEndian.Uint32(data[16:20]))
		height = int(binary.BigEndian.Uint32(data[20:24]))
	case len(data) >= 10 && (bytes.HasPrefix(data, []byte("GIF87a")) || bytes.HasPrefix(data, []byte("GIF89a"))):
		format = "gif"
		width = int(binary.LittleEndian.Uint16(data[6:8]))
		height = int(binary.LittleEndian.Uint16(data[8:10]))
	case len(data) >= 26 && bytes.HasPrefix(data, []byte("BM")):
		format = "bmp"
		width, height = bmpDimensions(data)
	case len(data) >= 12 && bytes.HasPrefix(data, []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")):
		format = "webp"
		width, height = webpDimensions(data)
	case len(data) >= 8 && (bytes.HasPrefix(data, []byte("II*\x00")) || bytes.HasPrefix(data, []byte("MM\x00*"))):
		format = "tiff"
		width, height = tiffDimensions(data)
	default:
		return "", 0, 0
	}
	if width < 0 {
		width = 0
	}
	if height < 0 {
		height = 0
	}
	return format, width, height
}

// bmpDimensions 解 BITMAPINFOHEADER（40 字节，宽高 u32）与 OS/2 BITMAPCOREHEADER（12 字节，
// 宽高 u16）两种 DIB 头。INFOHEADER 的 height 是有符号 int32：负值表示 top-down 排列，
// 取绝对值（审查发现：按 uint32 解会把 0xFFFFFF38 报成 42 亿像素高）。
func bmpDimensions(data []byte) (width int, height int) {
	dibSize := int(binary.LittleEndian.Uint32(data[14:18]))
	if dibSize == 12 { // OS/2 BITMAPCOREHEADER
		width = int(binary.LittleEndian.Uint16(data[18:20]))
		height = int(binary.LittleEndian.Uint16(data[20:22]))
		return width, height
	}
	if len(data) < 26 {
		return 0, 0
	}
	width = int(binary.LittleEndian.Uint32(data[18:22]))
	height32 := int32(binary.LittleEndian.Uint32(data[22:26]))
	if height32 < 0 {
		height32 = -height32
	}
	height = int(height32)
	return width, height
}

// jpegDimensions 扫 SOF0–CF 段头（跳过 DHT/DAC/JPG 与独立段），SOS 前必有尺寸段。
func jpegDimensions(data []byte) (width int, height int) {
	i := 2
	for i+4 <= len(data) {
		if data[i] != 0xFF {
			i++
			continue
		}
		marker := data[i+1]
		if marker == 0xFF {
			i++
			continue
		}
		if marker == 0x01 || (marker >= 0xD0 && marker <= 0xD9) {
			i += 2
			continue
		}
		if marker == 0xDA { // SOS：熵编码数据开始，尺寸必在此前
			break
		}
		segLen := int(binary.BigEndian.Uint16(data[i+2 : i+4]))
		if segLen < 2 {
			break
		}
		if marker >= 0xC0 && marker <= 0xCF && marker != 0xC4 && marker != 0xC8 && marker != 0xCC && i+9 <= len(data) {
			height = int(binary.BigEndian.Uint16(data[i+5 : i+7]))
			width = int(binary.BigEndian.Uint16(data[i+7 : i+9]))
			return width, height
		}
		i += 2 + segLen
	}
	return 0, 0
}

// webpDimensions 按三个 chunk 形态解画布尺寸（VP8 有损 / VP8L 无损 / VP8X 扩展）。
func webpDimensions(data []byte) (width int, height int) {
	i := 12 // RIFF(4) + size(4) + WEBP(4) 之后是 chunk 序列
	for i+8 <= len(data) {
		code := string(data[i : i+4])
		size := int(binary.LittleEndian.Uint32(data[i+4 : i+8]))
		if size < 0 { // 32 位构建下 uint32→int 可回绕为负（审查发现）
			break
		}
		body := i + 8
		switch code {
		case "VP8 ":
			// 帧起始码 0x9D 0x01 0x2A 后是宽高（14bit，LE，高 2bit 是缩放标记）
			if body+10 <= len(data) && data[body+3] == 0x9D && data[body+4] == 0x01 && data[body+5] == 0x2A {
				w := int(binary.LittleEndian.Uint16(data[body+6:body+8]) & 0x3FFF)
				h := int(binary.LittleEndian.Uint16(data[body+8:body+10]) & 0x3FFF)
				return w, h
			}
		case "VP8L":
			// 签名 0x2F 后 4 字节打包两个 14bit，尺寸 -1 存储
			if body+5 <= len(data) && data[body] == 0x2F {
				bits := binary.LittleEndian.Uint32(data[body+1 : body+5])
				w := int(bits&0x3FFF) + 1
				h := int((bits>>14)&0x3FFF) + 1
				return w, h
			}
		case "VP8X":
			// 画布尺寸 = 24bit LE 各 -1
			if body+10 <= len(data) {
				w := int(uint32(data[body+4])|uint32(data[body+5])<<8|uint32(data[body+6])<<16) + 1
				h := int(uint32(data[body+7])|uint32(data[body+8])<<8|uint32(data[body+9])<<16) + 1
				return w, h
			}
		}
		i = body + size + (size & 1) // chunk 按偶数字节对齐
	}
	return 0, 0
}

// ---- TIFF / EXIF 走读器 ----

type tiffReader struct {
	data []byte
	le   bool // little-endian（II）
	base int  // TIFF 头的文件绝对偏移（裸 TIFF 文件为 0，JPEG 里在 APP1 payload 内）
}

type tiffTag struct {
	valueType uint16
	count     uint32
	raw       []byte // 值字节（内联 / 偏移统一展开，已拷贝、做过边界检查）
}

type tiffTags struct {
	tags map[uint16]tiffTag
	le   bool // 与所在 TIFF 一致的全局字节序（tag 值按它解码）
}

// TIFF tag 常量（只列本项目要的）。
const (
	tagImageWidth   = 0x0100
	tagImageLength  = 0x0101
	tagMake         = 0x010F
	tagModel        = 0x0110
	tagOrientation  = 0x0112
	tagExifIFD      = 0x8769
	tagGPSIFD       = 0x8825
	tagExposureTime = 0x829A
	tagFNumber      = 0x829D
	tagISO          = 0x8827
	tagFocalLength  = 0x920A
	tagDateTimeOrig = 0x9003
	tagLensModel    = 0xA434
	tagGPSLatRef    = 0x0001
	tagGPSLat       = 0x0002
	tagGPSLngRef    = 0x0003
	tagGPSLng       = 0x0004
)

func tiffU16(data []byte, off int, le bool) uint16 {
	if off < 0 || off+2 > len(data) {
		return 0
	}
	if le {
		return binary.LittleEndian.Uint16(data[off : off+2])
	}
	return binary.BigEndian.Uint16(data[off : off+2])
}

func tiffU32(data []byte, off int, le bool) uint32 {
	if off < 0 || off+4 > len(data) {
		return 0
	}
	if le {
		return binary.LittleEndian.Uint32(data[off : off+4])
	}
	return binary.BigEndian.Uint32(data[off : off+4])
}

func newTiffReader(data []byte, start int) *tiffReader {
	if start < 0 || start+8 > len(data) {
		return nil
	}
	r := &tiffReader{data: data, base: start}
	switch {
	case data[start] == 'I' && data[start+1] == 'I':
		r.le = true
	case data[start] == 'M' && data[start+1] == 'M':
		r.le = false
	default:
		return nil
	}
	// magic 42 按 TIFF 自身字节序存储：II 为 2A 00，MM 为 00 2A——写死小端会让
	// 大端（iPhone 等大量相机的 EXIF）整块失效（审查发现）
	if r.le {
		if data[start+2] != 0x2A || data[start+3] != 0x00 {
			return nil
		}
	} else if data[start+2] != 0x00 || data[start+3] != 0x2A {
		return nil
	}
	return r
}

// u16 / u32 收**相对 TIFF 头**的偏移；越界安全返回 0（调用方对 0 的语义已容错）。
func (r *tiffReader) u16(rel int) uint16 { return tiffU16(r.data, r.base+rel, r.le) }
func (r *tiffReader) u32(rel int) uint32 { return tiffU32(r.data, r.base+rel, r.le) }

func (r *tiffReader) firstIFD() int {
	return int(r.u32(4))
}

// typeSize 返回 TIFF 值类型的单元字节数；未知类型返回 0（该条目跳过）。
func typeSize(valueType uint16) uint32 {
	switch valueType {
	case 1, 2, 7:
		return 1
	case 3:
		return 2
	case 4, 9:
		return 4
	case 5, 10:
		return 8
	default:
		return 0
	}
}

// collectIFD 走一个 IFD 收集全部 tag（hop 限制防环）。ifdRel 相对 TIFF 头。
func (r *tiffReader) collectIFD(ifdRel int, maxHops int) tiffTags {
	out := tiffTags{tags: map[uint16]tiffTag{}, le: r.le}
	for hop := 0; hop < maxHops; hop++ {
		if ifdRel <= 0 || ifdRel+2 > len(r.data)-r.base {
			break
		}
		abs := r.base + ifdRel
		count := int(tiffU16(r.data, abs, r.le))
		if count <= 0 || count > 512 || abs+2+count*12 > len(r.data) {
			break
		}
		for i := 0; i < count; i++ {
			entry := abs + 2 + i*12
			tag := tiffU16(r.data, entry, r.le)
			valueType := tiffU16(r.data, entry+2, r.le)
			cnt := tiffU32(r.data, entry+4, r.le)
			unit := typeSize(valueType)
			if unit == 0 || cnt == 0 {
				continue
			}
			total := uint64(unit) * uint64(cnt)
			if total > 1<<22 {
				continue
			}
			var valueOff int
			if total <= 4 {
				valueOff = entry + 8 // 内联值：直接放在条目的 4 字节字段里
			} else {
				valueOff = r.base + int(tiffU32(r.data, entry+8, r.le)) // 偏移相对 TIFF 头
			}
			if valueOff < 0 || uint64(valueOff)+total > uint64(len(r.data)) {
				continue
			}
			raw := make([]byte, total)
			copy(raw, r.data[valueOff:uint64(valueOff)+total])
			out.tags[tag] = tiffTag{valueType: valueType, count: cnt, raw: raw}
		}
		next := int(tiffU32(r.data, abs+2+count*12, r.le))
		if next <= ifdRel {
			break
		}
		ifdRel = next
	}
	return out
}

func (t tiffTags) get(tag uint16) (tiffTag, bool) {
	v, ok := t.tags[tag]
	return v, ok
}

// intValue：SHORT/LONG 值按 TIFF 全局字节序解 int。
func (t tiffTags) intValue(tag uint16) int {
	v, ok := t.tags[tag]
	if !ok {
		return 0
	}
	if v.valueType == 3 && len(v.raw) >= 2 {
		return int(tiffU16(v.raw, 0, t.le))
	}
	if len(v.raw) >= 4 {
		return int(tiffU32(v.raw, 0, t.le))
	}
	return 0
}

// ascii 取 ASCII 值（去尾部 \0 与空白）。
func (t tiffTags) ascii(tag uint16) string {
	v, ok := t.tags[tag]
	if !ok || v.valueType != 2 {
		return ""
	}
	return strings.TrimSpace(string(bytes.TrimRight(v.raw, "\x00")))
}

// rationals 解 RATIONAL 序列（num/den 各 u32）。
func (t tiffTags) rationals(tag uint16) [][2]uint32 {
	v, ok := t.tags[tag]
	if !ok || v.valueType != 5 || len(v.raw) < 8 {
		return nil
	}
	out := make([][2]uint32, 0, len(v.raw)/8)
	for i := 0; i+8 <= len(v.raw); i += 8 {
		out = append(out, [2]uint32{tiffU32(v.raw, i, t.le), tiffU32(v.raw, i+4, t.le)})
	}
	return out
}

// subIFDRel 取子 IFD 指针（相对 TIFF 头）；无则 0。
func (t tiffTags) subIFDRel(tag uint16) int {
	v, ok := t.tags[tag]
	if !ok || len(v.raw) < 4 {
		return 0
	}
	return int(tiffU32(v.raw, 0, t.le))
}

// tiffDimensions 从 IFD0 的 ImageWidth / ImageLength 取尺寸。
func tiffDimensions(data []byte) (width int, height int) {
	r := newTiffReader(data, 0)
	if r == nil {
		return 0, 0
	}
	tags := r.collectIFD(r.firstIFD(), 1)
	return tags.intValue(tagImageWidth), tags.intValue(tagImageLength)
}

// jpegExifStart 定位 JPEG APP1 Exif 段的 [TIFF 头绝对偏移, 段结束) 区间；找不到返回 (-1, 0)。
// 段结束偏移让走读器把解析范围限定在 APP1 内（审查发现：畸形 IFD 的值偏移否则可越过段边界
// 读进后续 JPEG 段字节——不 panic 但可能解析出垃圾字段）。
func jpegExifStart(data []byte) (int, int) {
	i := 2
	for i+4 <= len(data) {
		if data[i] != 0xFF {
			i++
			continue
		}
		marker := data[i+1]
		if marker == 0xFF {
			i++
			continue
		}
		if marker == 0x01 || (marker >= 0xD0 && marker <= 0xD9) {
			i += 2
			continue
		}
		if marker == 0xDA {
			break
		}
		segLen := int(binary.BigEndian.Uint16(data[i+2 : i+4]))
		if segLen < 2 {
			break
		}
		if marker == 0xE1 && i+10 <= len(data) && bytes.HasPrefix(data[i+4:i+10], []byte("Exif\x00\x00")) {
			end := i + 2 + segLen
			if end > len(data) {
				end = len(data) // 半截段：钳到文件尾
			}
			return i + 10, end
		}
		i += 2 + segLen
	}
	return -1, 0
}

// applyExif 把 JPEG APP1 / TIFF 文件头的 EXIF 填进 Info（无 EXIF 时全部留空，不报错）。
func applyExif(info *Info, data []byte) {
	var r *tiffReader
	if info.Format == "jpeg" {
		start, end := jpegExifStart(data)
		if start < 0 {
			return
		}
		r = newTiffReader(data[:end], start)
	} else {
		r = newTiffReader(data, 0)
	}
	if r == nil {
		return
	}
	ifd0 := r.collectIFD(r.firstIFD(), 1)
	if len(ifd0.tags) == 0 {
		return
	}
	info.Camera = joinCamera(ifd0.ascii(tagMake), ifd0.ascii(tagModel))
	info.Orientation = clampOrientation(ifd0.intValue(tagOrientation))
	if sub := ifd0.subIFDRel(tagExifIFD); sub > 0 {
		exif := r.collectIFD(sub, 1)
		info.TakenAt = exif.ascii(tagDateTimeOrig)
		info.Exposure = formatExposure(exif.rationals(tagExposureTime))
		info.FNumber = formatFNumber(exif.rationals(tagFNumber))
		info.ISO = exif.intValue(tagISO)
		info.FocalLength = formatFocalLength(exif.rationals(tagFocalLength))
		if lens := exif.ascii(tagLensModel); lens != "" {
			info.Lens = lens
		}
	}
	applyGps(info, r, ifd0)
}

// applyGps：GPS 只给「有 / 无 + 度分摘要」（隐私口径，不含秒与精确坐标）。
func applyGps(info *Info, r *tiffReader, ifd0 tiffTags) {
	sub := ifd0.subIFDRel(tagGPSIFD)
	if sub <= 0 {
		return
	}
	gps := r.collectIFD(sub, 1)
	latRef := gps.ascii(tagGPSLatRef)
	lngRef := gps.ascii(tagGPSLngRef)
	lat := gps.rationals(tagGPSLat)
	lng := gps.rationals(tagGPSLng)
	if len(lat) != 3 || len(lng) != 3 || latRef == "" || lngRef == "" {
		return
	}
	// 两方向都成功才置 HasGps（审查发现：半边有效会产生带前导空格的半条摘要）
	latSummary := formatGpsSummary(latRef, lat)
	lngSummary := formatGpsSummary(lngRef, lng)
	if latSummary == "" || lngSummary == "" {
		return
	}
	info.HasGps = true
	info.GpsSummary = latSummary + " " + lngSummary
}

// formatGpsSummary：N39°54′ 形态的度分摘要。
func formatGpsSummary(ref string, dms [][2]uint32) string {
	degrees := dmsToFloat(dms)
	if degrees < 0 || math.IsNaN(degrees) {
		return ""
	}
	deg := int(degrees)
	minutes := int((degrees - float64(deg)) * 60)
	// 首字符按 rune 取（审查发现：[:1] 按字节切会把非 ASCII 引用切碎成非法 UTF-8）
	refRunes := []rune(strings.ToUpper(strings.TrimSpace(ref)))
	if len(refRunes) == 0 {
		return ""
	}
	return fmt.Sprintf("%s%d°%02d′", string(refRunes[0]), deg, minutes)
}

func dmsToFloat(dms [][2]uint32) float64 {
	if len(dms) != 3 {
		return math.NaN()
	}
	var parts [3]float64
	for i, item := range dms {
		if item[1] == 0 {
			return math.NaN()
		}
		parts[i] = float64(item[0]) / float64(item[1])
	}
	return parts[0] + parts[1]/60 + parts[2]/3600
}

func joinCamera(make, model string) string {
	make = strings.TrimSpace(make)
	model = strings.TrimSpace(model)
	switch {
	case make != "" && model != "":
		if strings.Contains(model, make) {
			return model
		}
		return make + " " + model
	case make != "":
		return make
	default:
		return model
	}
}

func clampOrientation(v int) int {
	if v >= 1 && v <= 8 {
		return v
	}
	return 0
}

// formatExposure：≤1s 显示 1/Ns（分母四舍五入），>1s 显示秒。
func formatExposure(items [][2]uint32) string {
	if len(items) == 0 {
		return ""
	}
	num, den := items[0][0], items[0][1]
	if num == 0 || den == 0 {
		return ""
	}
	seconds := float64(num) / float64(den)
	if seconds <= 0 {
		return ""
	}
	if seconds < 1 {
		return fmt.Sprintf("1/%ds", int(math.Round(1/seconds)))
	}
	return fmt.Sprintf("%.1fs", seconds)
}

func formatFNumber(items [][2]uint32) string {
	if len(items) == 0 {
		return ""
	}
	num, den := items[0][0], items[0][1]
	if num == 0 || den == 0 {
		return ""
	}
	return fmt.Sprintf("f/%.1f", float64(num)/float64(den))
}

func formatFocalLength(items [][2]uint32) string {
	if len(items) == 0 {
		return ""
	}
	num, den := items[0][0], items[0][1]
	if num == 0 || den == 0 {
		return ""
	}
	return fmt.Sprintf("%dmm", int(math.Round(float64(num)/float64(den))))
}
