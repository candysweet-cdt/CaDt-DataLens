// Package chardec：文本编解码纯函数（GBK/GB18030/ISO-8859-1/US-ASCII/UTF-8）。
// 从 app_file.go 同包拆出，app_file / reading / sqlview / webtools /
// internal/patch 共用同一套实现，两侧不得各写一份。
package chardec

import (
	"bytes"
	"fmt"
	"io"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/transform"
)

// DecodeBytes 把原始字节按 enc 解码为文本；enc 为空时自动探测
// （UTF-8 有效即 UTF-8，否则试 GBK，最后按 UTF-8 兜底）。
// 返回实际使用的编码名。
func DecodeBytes(raw []byte, enc string) (string, string, error) {
	switch enc {
	case "gbk":
		text, err := decodeWith(simplifiedchinese.GBK.NewDecoder(), raw)
		return text, "gbk", err
	case "gb18030":
		text, err := decodeWith(simplifiedchinese.GB18030.NewDecoder(), raw)
		return text, "gb18030", err
	case "iso-8859-1", "us-ascii":
		text, err := decodeWith(charmap.ISO8859_1.NewDecoder(), raw)
		used := enc
		if enc == "us-ascii" {
			used = "us-ascii"
		}
		return text, used, err
	case "utf-8":
		return string(raw), "utf-8", nil
	}
	if utf8.Valid(raw) {
		return string(raw), "utf-8", nil
	}
	if text, err := decodeWith(simplifiedchinese.GBK.NewDecoder(), raw); err == nil {
		return text, "gbk", nil
	}
	return string(raw), "utf-8", nil
}

// DecodeDocumentBytes 对自动打开的文档额外识别 GB18030 四字节字符。
// GBK 解码器遇到这些字符会返回替换符而不是错误。仅当 GBK 已有损、
// 且 GB18030 完整回编码逐字节一致时才改判；不干预手动选择的编码。
func DecodeDocumentBytes(raw []byte, enc string) (string, string, error) {
	text, used, err := DecodeBytes(raw, enc)
	if err != nil || (enc != "" && enc != "auto") || used != "gbk" || !strings.ContainsRune(text, utf8.RuneError) {
		return text, used, err
	}
	candidate, _, decodeErr := DecodeBytes(raw, "gb18030")
	if decodeErr == nil && matchesGB18030(candidate, raw) {
		return candidate, "gb18030", nil
	}
	return text, used, nil
}

// 分块核对，避免大文件再分配整份回编码副本。
func matchesGB18030(text string, raw []byte) bool {
	r := transform.NewReader(strings.NewReader(text), simplifiedchinese.GB18030.NewEncoder())
	var buf [4096]byte
	for {
		n, err := r.Read(buf[:])
		if n > len(raw) || !bytes.Equal(buf[:n], raw[:n]) {
			return false
		}
		raw = raw[n:]
		if err != nil {
			return err == io.EOF && len(raw) == 0
		}
	}
}

// decodeWith 用给定解码器解字节；解码器为 nil 时调用方已先行处理，这里不做兜底。
func decodeWith(dec *encoding.Decoder, raw []byte) (string, error) {
	out, _, err := transform.Bytes(dec, raw)
	if err != nil {
		return "", err
	}
	return string(out), nil
}

func encoderFor(enc string) *encoding.Encoder {
	switch enc {
	case "gbk":
		enc := simplifiedchinese.GBK.NewEncoder()
		return enc
	case "gb18030":
		enc := simplifiedchinese.GB18030.NewEncoder()
		return enc
	case "iso-8859-1", "us-ascii":
		enc := charmap.ISO8859_1.NewEncoder()
		return enc
	}
	return nil
}

// EncodeString 把文本编码为指定编码字节；未知编码按 UTF-8 原样返回，
// 无法表示的字符经 ReplaceUnsupported 替换。
func EncodeString(text, enc string) ([]byte, error) {
	return encodeString(text, enc, false)
}

func encodeString(text, enc string, strict bool) ([]byte, error) {
	if enc == "us-ascii" {
		for _, r := range text {
			if r > 0x7F {
				return nil, fmt.Errorf("包含非 ASCII 字符，无法用 US-ASCII 编码保存")
			}
		}
		return []byte(text), nil
	}
	encImpl := encoderFor(enc)
	if encImpl == nil {
		return []byte(text), nil
	}
	var buf bytes.Buffer
	if !strict {
		encImpl = encoding.ReplaceUnsupported(encImpl)
	}
	writer := transform.NewWriter(&buf, encImpl)
	if _, err := writer.Write([]byte(text)); err != nil {
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// CanEncode 判断文本能否用指定编码无损表示（不启用替换模式）。
func CanEncode(content, enc string) bool {
	encImpl := encoderFor(enc)
	if encImpl == nil {
		return true
	}
	var buf bytes.Buffer
	if _, err := transform.NewWriter(&buf, encImpl).Write([]byte(content)); err != nil {
		return false
	}
	return true
}

// BuildSaveBytes 按目标文件的换行风格 / BOM / 编码把文本转成落盘字节。
func BuildSaveBytes(content, eol string, hasBom bool, enc string) ([]byte, error) {
	return buildSaveBytes(content, eol, hasBom, enc, false)
}

// BuildDocumentBytes 用于编辑器保存。编码时直接拒绝不可表示的字符，
// 不先预检再转码两遍；其他消费者继续使用 BuildSaveBytes 原有的替换语义。
func BuildDocumentBytes(content, eol string, hasBom bool, enc string) ([]byte, error) {
	return buildSaveBytes(content, eol, hasBom, enc, true)
}

func buildSaveBytes(content, eol string, hasBom bool, enc string, strict bool) ([]byte, error) {
	content = strings.ReplaceAll(content, "\r\n", "\n")
	if eol == "crlf" {
		content = strings.ReplaceAll(content, "\n", "\r\n")
	}
	raw, err := encodeString(content, enc, strict)
	if strict && err != nil {
		return nil, fmt.Errorf("当前文本含 %s 无法表示的字符，未写入文件。请改用 UTF-8 保存", strings.ToUpper(enc))
	}
	if err != nil {
		return nil, err
	}
	if hasBom && (enc == "" || enc == "utf-8" || enc == "auto") {
		raw = append([]byte{0xEF, 0xBB, 0xBF}, raw...)
	}
	return raw, nil
}

// LooksBinary 按控制字符占比粗判二进制（只看前 8KB，NUL 立即判定）。
func LooksBinary(raw []byte) bool {
	sample := raw
	if len(sample) > 8192 {
		sample = sample[:8192]
	}
	if len(sample) == 0 {
		return false
	}
	control := 0
	for _, b := range sample {
		if b == 0 {
			return true
		}
		if b == '\t' || b == '\n' || b == '\r' {
			continue
		}
		if b < 0x20 || b == 0x7F {
			control++
		}
	}
	return control*10 > len(sample)
}
