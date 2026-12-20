// bmp.go：把 DIB 像素包装成 32 位 BMP（纯函数，可单测）。
//
// 冻结帧交给遮罩页用的是未压缩 BMP 而不是 PNG：Go 标准库编码一张 4K PNG 的耗时随内容
// 从约 0.1 s 涨到约 0.8 s，写 BMP 恒定在几十毫秒（方案 §3.3 的基准）。像素由 GDI 的
// GetDIBits 直接写进复用缓冲，这里只负责前面那 66 个字节，正文零拷贝地写给路由。
package screencap

import "encoding/binary"

const (
	bmpFileHeaderSize = 14
	bmpInfoHeaderSize = 40
	bmpMaskBytes      = 12
	// biBitFields 是 BI_BITFIELDS：带三个颜色掩码的未压缩像素。
	biBitFields = 3
)

// bmpHeader 返回 32 位 BMP 的文件头 + 信息头 + 三个颜色掩码（共 66 字节）。
// 行序自下而上（与 DIB 的原生行序一致，像素不用翻面）。用 BI_BITFIELDS + 只声明 R/G/B
// 三个掩码是为了显式说明「没有 alpha」：32 位 BI_RGB 的第 4 字节语义有歧义，个别解码器
// 会把非零当成透明。
func bmpHeader(width, height int) []byte {
	offset := bmpFileHeaderSize + bmpInfoHeaderSize + bmpMaskBytes
	buf := make([]byte, offset)
	buf[0], buf[1] = 'B', 'M'
	binary.LittleEndian.PutUint32(buf[2:], uint32(offset+width*height*4))
	binary.LittleEndian.PutUint32(buf[10:], uint32(offset))

	i := bmpFileHeaderSize
	binary.LittleEndian.PutUint32(buf[i:], bmpInfoHeaderSize)
	binary.LittleEndian.PutUint32(buf[i+4:], uint32(width))
	binary.LittleEndian.PutUint32(buf[i+8:], uint32(height)) // 正数 = 自下而上
	binary.LittleEndian.PutUint16(buf[i+12:], 1)             // biPlanes
	binary.LittleEndian.PutUint16(buf[i+14:], 32)            // biBitCount
	binary.LittleEndian.PutUint32(buf[i+16:], biBitFields)
	binary.LittleEndian.PutUint32(buf[i+20:], uint32(width*height*4))
	m := i + bmpInfoHeaderSize
	binary.LittleEndian.PutUint32(buf[m:], 0x00FF0000)   // R
	binary.LittleEndian.PutUint32(buf[m+4:], 0x0000FF00) // G
	binary.LittleEndian.PutUint32(buf[m+8:], 0x000000FF) // B
	return buf
}
