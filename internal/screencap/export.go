// export.go：导出落盘的纯函数（data URL 解析、文件名生成）。落盘本身在 screencap.go 的 writeFile。
package screencap

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const dataURLMarker = "base64,"

// DecodeDataURL 解析 data:image/…;base64,… 载荷，并校验结果是 PNG。
func DecodeDataURL(dataURL string) ([]byte, error) {
	idx := strings.Index(dataURL, dataURLMarker)
	if idx < 0 {
		return nil, errors.New("无效的图片数据 URL")
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(dataURL[idx+len(dataURLMarker):]))
	if err != nil {
		return nil, fmt.Errorf("图片数据解码失败：%w", err)
	}
	if !bytes.HasPrefix(raw, []byte("\x89PNG\r\n\x1a\n")) {
		return nil, errors.New("导出结果不是 PNG")
	}
	return raw, nil
}

// ScreenshotName 是默认文件名主体：「CaDt-DataLens 截图 2026-12-20 153000」。
func ScreenshotName(t time.Time) string {
	return "CaDt-DataLens 截图 " + t.Format("2006-01-02 150405")
}

// maxBaseNameRunes 限制文件名主体长度，免得超长提示名顶破路径上限。
const maxBaseNameRunes = 80

// imageExtensions 是提示名末尾会被剥掉的图片扩展名：页面给的提示名通常自带 .png，
// 落盘时由本包统一补扩展名，免得出现「xxx.png.png」。
var imageExtensions = []string{".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}

// SafeBaseName 把页面给的提示名清洗成安全的文件名主体：去掉路径分隔符与 Windows 非法字符、
// 剥掉末尾的图片扩展名与结尾的点和空格、限长；清洗后为空则回落 fallback。页面传来的文本一律当不可信。
func SafeBaseName(hint, fallback string) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || strings.ContainsRune(`<>:"/\|?*`, r) {
			return -1
		}
		return r
	}, strings.TrimSpace(hint))
	for _, ext := range imageExtensions {
		if lower := strings.ToLower(cleaned); strings.HasSuffix(lower, ext) {
			cleaned = cleaned[:len(cleaned)-len(ext)]
			break
		}
	}
	cleaned = strings.TrimRight(cleaned, ". ")
	if cleaned == "" {
		return fallback
	}
	// 设备保留名（CON / NUL / COM1 …，带扩展名的写法同样算）当前缀补下划线：否则文件会被当成设备，
	// 创建 / 改名失败或写进了设备。
	stem := cleaned
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	if isDOSDeviceName(strings.ToLower(stem)) {
		cleaned = "_" + cleaned
	}
	if runes := []rune(cleaned); len(runes) > maxBaseNameRunes {
		cleaned = string(runes[:maxBaseNameRunes])
	}
	return cleaned
}

// dosDeviceNames 是不分扩展名也保留的四个设备名；COM1–COM9、LPT1–LPT9 另行按格式判定。
var dosDeviceNames = map[string]bool{"con": true, "prn": true, "aux": true, "nul": true}

func isDOSDeviceName(stem string) bool {
	if dosDeviceNames[stem] {
		return true
	}
	return len(stem) == 4 && (stem[:3] == "com" || stem[:3] == "lpt") && stem[3] >= '1' && stem[3] <= '9'
}

// maxUniqueSuffix 是重名后缀的探测上限；超过就直接返回，交给写入报错而不是死循环。
const maxUniqueSuffix = 9999

// UniqueFilename 在 dir 里给「base + ext」找一个还不存在的文件名：重名时加「 (2)」「 (3)」。
// 只有确认「文件已存在」才换下一个候选；别的错误（断开的网络路径、没盘的光驱、非法名）直接
// 返回首个候选，交给写入去报错——不然会一路试到上限，每次探测都在等一个不可达的设备。
func UniqueFilename(dir, base, ext string) string {
	candidate := filepath.Join(dir, base+ext)
	for i := 2; ; i++ {
		// err == nil 才是「确认已存在」，换下一个候选；查不到（或查不出原因）都直接用当前候选。
		if _, err := os.Stat(candidate); err != nil || i > maxUniqueSuffix {
			return candidate
		}
		candidate = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", base, i, ext))
	}
}
