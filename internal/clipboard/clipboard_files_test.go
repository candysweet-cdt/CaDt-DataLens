package clipboard

// clipboard_files_test.go：CF_HDROP 载荷的纯字节层测试（不碰真实剪贴板）。
// 覆盖 buildDropFiles 的头部与双 \0 结尾、parseDropFiles 的往返 / 容错 / 拒绝，
// 以及 describeEntries 的 Missing 统计（用 t.TempDir，真实磁盘但临时目录）。

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// wideUnits 把 DROPFILES 载荷的列表段解成 UTF-16 单元，便于逐字节断言。
func wideUnits(t *testing.T, data []byte) []uint16 {
	t.Helper()
	if len(data) < dropFilesHeaderSize {
		t.Fatalf("载荷不足头部长度：%d 字节", len(data))
	}
	body := data[dropFilesHeaderSize:]
	units := make([]uint16, 0, len(body)/2)
	for i := 0; i+1 < len(body); i += 2 {
		units = append(units, binary.LittleEndian.Uint16(body[i:i+2]))
	}
	return units
}

func TestBuildDropFilesHeader(t *testing.T) {
	data := buildDropFiles([]string{"C:\\data\\a.txt"})
	if got := binary.LittleEndian.Uint32(data[0:4]); got != dropFilesHeaderSize {
		t.Errorf("pFiles = %d，想要 %d（列表紧跟 20 字节头）", got, dropFilesHeaderSize)
	}
	for i, b := range data[4:dropFilesWideField] {
		if b != 0 {
			t.Errorf("pt / fNC 应当全 0，第 %d 字节是 %d", i+4, b)
			break
		}
	}
	if got := binary.LittleEndian.Uint32(data[dropFilesWideField:]); got != 1 {
		t.Errorf("fWide = %d，想要 1（UTF-16 路径列表）", got)
	}
	if len(data)%2 != 0 {
		t.Errorf("载荷长度应为偶数（UTF-16），得到 %d", len(data))
	}
	// 路径 + 每条的 \0 + 末尾终止 \0
	want := dropFilesHeaderSize + (len("C:\\data\\a.txt")+2)*2
	if len(data) != want {
		t.Errorf("载荷长度 = %d，想要 %d", len(data), want)
	}
	units := wideUnits(t, data)
	if len(units) < 2 || units[len(units)-1] != 0 || units[len(units)-2] != 0 {
		t.Errorf("末尾必须是双 \\0，得到 %v", units)
	}
}

func TestBuildDropFilesEmptyList(t *testing.T) {
	// 空列表也要是一段合法载荷：只有头 + 一个终止 \0，parse 回来是空列表。
	data := buildDropFiles(nil)
	if len(data) != dropFilesHeaderSize+2 {
		t.Fatalf("空列表载荷长度 = %d，想要 %d", len(data), dropFilesHeaderSize+2)
	}
	paths, err := parseDropFiles(data)
	if err != nil {
		t.Fatalf("parseDropFiles 失败：%v", err)
	}
	if len(paths) != 0 {
		t.Errorf("空列表应解析出 0 条，得到 %v", paths)
	}
}

func TestBuildDropFilesSkipsBlankPath(t *testing.T) {
	data := buildDropFiles([]string{"", "C:\\a.txt", "  "})
	paths, err := parseDropFiles(data)
	if err != nil {
		t.Fatalf("parseDropFiles 失败：%v", err)
	}
	// 空串被跳过；纯空格是合法（虽然罕见）的路径，保留——SetFiles 才做 trim。
	if len(paths) != 2 || paths[0] != "C:\\a.txt" || paths[1] != "  " {
		t.Errorf("解析结果 = %#v，想要 [C:\\a.txt, '  ']", paths)
	}
}

func TestDropFilesRoundTrip(t *testing.T) {
	cases := []struct {
		name  string
		paths []string
	}{
		{"单个文件", []string{"C:\\data\\sample.json"}},
		{"多个文件", []string{"C:\\data\\a.json", "C:\\data\\b.yaml", "D:\\other\\c.csv"}},
		{"中文与空格", []string{"C:\\我的 文件\\数据 表.csv", "C:\\资料\\笔记.txt"}},
		{"目录", []string{"C:\\data\\sub", "C:\\data\\另一个 目录"}},
		{"长路径", []string{"C:\\data\\" + strings.Repeat("deep\\", 40) + "file.txt"}},
		{"emoji（代理对）", []string{"C:\\data\\🎉 报告.xlsx"}},
		{"空列表", nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := parseDropFiles(buildDropFiles(c.paths))
			if err != nil {
				t.Fatalf("parseDropFiles 失败：%v", err)
			}
			if c.paths == nil {
				if len(got) != 0 {
					t.Fatalf("空列表应解析出 0 条，得到 %#v", got)
				}
				return
			}
			if len(got) != len(c.paths) {
				t.Fatalf("解析出 %d 条，想要 %d 条：%#v", len(got), len(c.paths), got)
			}
			for i := range c.paths {
				if got[i] != c.paths[i] {
					t.Errorf("第 %d 条 = %q，想要 %q", i, got[i], c.paths[i])
				}
			}
		})
	}
}

func TestParseDropFilesToleratesPadding(t *testing.T) {
	// GlobalSize 会按分配粒度补齐，读回来的字节数常大于实际载荷：尾部多出来的 \0 必须当结束符。
	data := append(buildDropFiles([]string{"C:\\a.txt", "C:\\b.txt"}), make([]byte, 64)...)
	paths, err := parseDropFiles(data)
	if err != nil {
		t.Fatalf("parseDropFiles 失败：%v", err)
	}
	if len(paths) != 2 || paths[0] != "C:\\a.txt" || paths[1] != "C:\\b.txt" {
		t.Errorf("解析结果 = %#v，想要 [C:\\a.txt C:\\b.txt]", paths)
	}
}

func TestParseDropFilesRejects(t *testing.T) {
	good := buildDropFiles([]string{"C:\\a.txt"})
	cases := []struct {
		name string
		data []byte
	}{
		{"数据太短", []byte{1, 2, 3}},
		{"偏移过小", withWord(good, 0, 4)},
		{"偏移越界", withWord(good, 0, uint32(len(good)+8))},
		{"ANSI 列表", withWord(good, dropFilesWideField, 0)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if _, err := parseDropFiles(c.data); err == nil {
				t.Error("应当报错")
			}
		})
	}
}

// withWord 复制一份载荷并把 offset 处 4 字节改写成 value（不污染用例共享的 good）。
func withWord(data []byte, offset int, value uint32) []byte {
	out := append([]byte(nil), data...)
	binary.LittleEndian.PutUint32(out[offset:], value)
	return out
}

func TestDescribeEntries(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "数据 表.csv")
	if err := os.WriteFile(file, []byte("a,b\n"), 0o644); err != nil {
		t.Fatalf("写测试文件失败：%v", err)
	}
	sub := filepath.Join(dir, "子目录")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatalf("建测试目录失败：%v", err)
	}
	gone := filepath.Join(dir, "已不存在.txt")

	files := describeEntries([]string{file, sub, gone})
	if len(files.Entries) != 2 {
		t.Fatalf("条目数 = %d，想要 2（不存在的路径要被滤掉）：%#v", len(files.Entries), files.Entries)
	}
	if files.Missing != 1 {
		t.Errorf("Missing = %d，想要 1", files.Missing)
	}
	if files.Entries[0].Path != file || files.Entries[0].Name != "数据 表.csv" || files.Entries[0].IsDir {
		t.Errorf("文件条目不符：%#v", files.Entries[0])
	}
	if files.Entries[1].Path != sub || files.Entries[1].Name != "子目录" || !files.Entries[1].IsDir {
		t.Errorf("目录条目不符：%#v", files.Entries[1])
	}
}

func TestDescribeEntriesAllMissing(t *testing.T) {
	dir := t.TempDir()
	files := describeEntries([]string{filepath.Join(dir, "x"), filepath.Join(dir, "y")})
	if len(files.Entries) != 0 || files.Missing != 2 {
		t.Errorf("全部失效时应 Entries 空、Missing=2，得到 %#v", files)
	}
}

// isMissingError 判定：只有「确实不存在」才计入 Missing；权限 / I/O 错误不算，
// 否则会把权限问题误报成「文件已不存在」。用纯错误值表驱动，跨平台稳定。
func TestIsMissingError(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"不存在", fs.ErrNotExist, true},
		{"包装的不存在", fmt.Errorf("stat: %w", fs.ErrNotExist), true},
		{"权限不足", fs.ErrPermission, false},
		{"其它 I/O 错误", errors.New("disk error"), false},
		{"无错误", nil, false},
	}
	for _, c := range cases {
		if got := isMissingError(c.err); got != c.want {
			t.Errorf("isMissingError(%s) = %v, want %v", c.name, got, c.want)
		}
	}
}
