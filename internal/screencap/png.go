// png.go：截图冻结帧的无损传输。WebView2 传大块裸位图很慢，保留 PNG 压缩。
// 输入固定为倒排 BGRA、输出固定为不透明 RGB8，一趟完成换行序、换通道和行滤波。
package screencap

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"fmt"
	"hash/crc32"
)

func encodeFramePNG(f Frame) ([]byte, error) {
	if f.Width <= 0 || f.Height <= 0 || f.Width > maxPixels/f.Height {
		return nil, fmt.Errorf("帧尺寸无效（%dx%d）", f.Width, f.Height)
	}
	if len(f.Pix) != f.Width*f.Height*4 {
		return nil, fmt.Errorf("像素缓冲与帧尺寸不一致（%dx%d，%d 字节）", f.Width, f.Height, len(f.Pix))
	}
	var buf bytes.Buffer
	buf.WriteString("\x89PNG\r\n\x1a\n")
	var header [13]byte
	binary.BigEndian.PutUint32(header[:4], uint32(f.Width))
	binary.BigEndian.PutUint32(header[4:8], uint32(f.Height))
	header[8], header[9] = 8, 2 // RGB8，不使用 DIB 中未定义的第 4 字节
	buf.WriteString("\x00\x00\x00\x00IHDR")
	buf.Write(header[:])
	finishPNGChunk(&buf, 8)

	start := buf.Len()
	buf.WriteString("\x00\x00\x00\x00IDAT")
	z, err := zlib.NewWriterLevel(&buf, zlib.BestSpeed)
	if err != nil {
		return nil, err
	}
	// 每行只抽样比较上方和左方的像素，免去通用编码器逐行试算五种滤波的开销。
	row := make([]byte, 1+3*f.Width)
	stride := 4 * f.Width
	var prev []byte
	for end := len(f.Pix); end > 0; end -= stride {
		src := f.Pix[end-stride : end]
		filterCaptureRow(row, src, prev)
		prev = src
		if _, err := z.Write(row); err != nil {
			return nil, err
		}
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	finishPNGChunk(&buf, start)
	buf.WriteString("\x00\x00\x00\x00IEND")
	finishPNGChunk(&buf, buf.Len()-8)
	return buf.Bytes(), nil
}

func filterCaptureRow(dst, src, prev []byte) {
	score := 0
	if prev != nil {
		for i := 4; i < len(src); i += 4 * 17 {
			for j := i; j < i+3; j++ {
				if src[j] == prev[j] {
					score++
				}
				if src[j] == src[j-4] {
					score--
				}
			}
		}
	}
	if score > 0 {
		dst[0] = 2 // Up
		for i, j := 0, 1; i < len(src); i, j = i+4, j+3 {
			dst[j], dst[j+1], dst[j+2] = src[i+2]-prev[i+2], src[i+1]-prev[i+1], src[i]-prev[i]
		}
		return
	}
	dst[0] = 1 // Sub
	var r, g, b byte
	for i, j := 0, 1; i < len(src); i, j = i+4, j+3 {
		dst[j], dst[j+1], dst[j+2] = src[i+2]-r, src[i+1]-g, src[i]-b
		r, g, b = src[i+2], src[i+1], src[i]
	}
}

// 直接在最终缓冲上回填块长度，CRC 覆盖类型和数据，避免再复制一次整块 IDAT。
func finishPNGChunk(buf *bytes.Buffer, start int) {
	chunk := buf.Bytes()[start:]
	binary.BigEndian.PutUint32(chunk[:4], uint32(len(chunk)-8))
	buf.Write(binary.BigEndian.AppendUint32(nil, crc32.ChecksumIEEE(chunk[4:])))
}
