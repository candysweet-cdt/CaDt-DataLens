package clipboard

// clipboard_files.go：系统剪贴板「文件列表」的纯数据层（无 build tag，平台无关）。
//
// 只做两件与 OS 无关的事，Win32 调用全在 clipboard_files_windows.go：
//   - buildDropFiles：拼出 CF_HDROP 的 DROPFILES 载荷（UTF-16 路径列表 + 双 \0 结尾）；
//   - parseDropFiles：反向解析（读资源管理器 / 其它程序复制过来的文件列表）；
//   - describeEntries：把路径补成前端要的条目（Name / IsDir / Missing）。
// 单测只测这三条，不碰真实剪贴板（CI / 非 Windows 都能跑）。

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf16"
)

// isMissingError 判断 Stat 错误是否表示「路径确实不存在」——只有这类才计入 Missing。
// 权限不足 / I/O 错误等不算 Missing，避免把问题误报成「文件已不存在」。
func isMissingError(err error) bool {
	return err != nil && errors.Is(err, fs.ErrNotExist)
}

const (
	// dropFilesHeaderSize 是 DROPFILES 结构体大小：
	// DWORD pFiles(4) + POINT pt(8) + BOOL fNC(4) + BOOL fWide(4)。
	dropFilesHeaderSize = 20
	// dropFilesWideField 是 fWide 字段的偏移，非 0 表示后面跟 UTF-16 路径列表。
	dropFilesWideField = 16
)

// ErrUnsupported 表示当前平台不支持系统剪贴板的文件列表。
// 非 Windows 桩的 SetFiles 现在静默 no-op（避免前端误报失败）、Files 返回空列表，
// 故当前无代码返回它；保留供将来需要显式区分「平台不支持」的调用方使用。
var ErrUnsupported = errors.New("系统剪贴板文件列表只在 Windows 上支持")

// ClipboardEntry 是剪贴板里的一条文件 / 目录（json tag 与前端消费的字段一致）。
type ClipboardEntry struct {
	Path  string `json:"path"`
	Name  string `json:"name"`
	IsDir bool   `json:"isDir"`
}

// ClipboardFiles 是系统剪贴板当前的文件列表：
//   - Entries：仍然存在的文件 / 目录；
//   - Cut：剪贴板标了「移动」（Preferred DropEffect = DROPEFFECT_MOVE），粘贴应按剪切处理；
//   - Missing：列在剪贴板里但磁盘上已不存在的条数（资源管理器已把剪切走的移走、用户删了文件）。
type ClipboardFiles struct {
	Entries []ClipboardEntry `json:"entries"`
	Cut     bool             `json:"cut"`
	Missing int              `json:"missing"`
}

// buildDropFiles 按 DROPFILES 拼出 CF_HDROP 的载荷：
// 20 字节头（pFiles 指向列表起点、fWide = TRUE）+ 每条路径的 UTF-16 编码、各自以 \0 结尾，
// 整个列表末尾再补一个 \0 —— 也就是 Windows 要求的「双 \0 结尾」。
func buildDropFiles(paths []string) []byte {
	units := make([]uint16, 0, 64)
	for _, path := range paths {
		if path == "" {
			continue
		}
		units = append(units, utf16.Encode([]rune(path))...)
		units = append(units, 0)
	}
	units = append(units, 0) // 列表终止符：与上一条路径的 \0 一起构成双 \0

	out := make([]byte, dropFilesHeaderSize+len(units)*2)
	binary.LittleEndian.PutUint32(out[0:4], dropFilesHeaderSize) // pFiles：列表紧跟在结构体后面
	binary.LittleEndian.PutUint32(out[dropFilesWideField:], 1)   // fWide = TRUE
	for i, unit := range units {
		binary.LittleEndian.PutUint16(out[dropFilesHeaderSize+i*2:], unit)
	}
	return out
}

// parseDropFiles 反向解析 DROPFILES 载荷，返回路径列表（不含结尾空串）。
// 尾部多出来的 \0（GlobalSize 会按分配粒度补齐，别家程序也可能多写几个）一律当结束符忽略。
func parseDropFiles(data []byte) ([]string, error) {
	if len(data) < dropFilesHeaderSize {
		return nil, fmt.Errorf("剪贴板文件列表数据不完整（%d 字节）", len(data))
	}
	offset := int(binary.LittleEndian.Uint32(data[0:4]))
	if offset < dropFilesHeaderSize || offset > len(data) {
		return nil, fmt.Errorf("剪贴板文件列表偏移无效：%d", offset)
	}
	if binary.LittleEndian.Uint32(data[dropFilesWideField:]) == 0 {
		return nil, errors.New("剪贴板文件列表不是 Unicode 格式")
	}

	body := data[offset:]
	units := make([]uint16, 0, len(body)/2)
	for i := 0; i+1 < len(body); i += 2 {
		units = append(units, binary.LittleEndian.Uint16(body[i:i+2]))
	}

	paths := make([]string, 0, 4)
	start := 0
	for i, unit := range units {
		if unit != 0 {
			continue
		}
		if i == start {
			break // 空字段 = 列表结束
		}
		paths = append(paths, string(utf16.Decode(units[start:i])))
		start = i + 1
	}
	if start < len(units) {
		// 没有终止符的尾巴（别家程序写得糙）：照样收下，不静默丢路径。
		if tail := strings.TrimRight(string(utf16.Decode(units[start:])), "\x00"); tail != "" {
			paths = append(paths, tail)
		}
	}
	return paths, nil
}

// describeEntries 把路径补成前端要的条目：Name 取最后一段、IsDir 由 os.Stat 判定。
// 列在剪贴板里但已不存在的路径被滤掉，只计入 Missing —— 否则粘贴时会刷一串
// 「源文件不存在」的失败提示（资源管理器把剪切的文件移走后剪贴板仍是旧列表）。
func describeEntries(paths []string) ClipboardFiles {
	files := ClipboardFiles{Entries: make([]ClipboardEntry, 0, len(paths))}
	for _, path := range paths {
		info, err := os.Stat(path)
		if err != nil {
			// 只有「确实不存在」才计入 Missing（前端据此提示「文件已不存在」）。
			// 权限不足 / I/O 错误等静默排除出 Entries，让前端回退内存态，不误报文件丢失。
			if isMissingError(err) {
				files.Missing++
			}
			continue
		}
		files.Entries = append(files.Entries, ClipboardEntry{
			Path:  path,
			Name:  filepath.Base(path),
			IsDir: info.IsDir(),
		})
	}
	return files
}
