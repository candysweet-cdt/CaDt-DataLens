package screencap

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// testTime 是文件名用例的固定时间。
var testTime = time.Date(2026, 12, 20, 15, 30, 0, 0, time.Local)

// ---- 显示器几何 ----

// 三块屏：副屏 A 在主屏左侧（原点为负），副屏 B 在主屏正下方；整体是 L 形，
// 外接矩形 (-800,0)-(1920,2280) 里有死区。
var layout = []Monitor{
	{Device: "B", X: 0, Y: 1080, Width: 1920, Height: 1200, Scale: 1},
	{Device: "P", X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true, Scale: 1.5},
	{Device: "A", X: -800, Y: 0, Width: 800, Height: 600, Scale: 1},
}

func TestSortMonitorsPrimaryFirstThenLeftToRight(t *testing.T) {
	ms := append([]Monitor(nil), layout...)
	SortMonitors(ms)
	got := make([]string, 0, len(ms))
	for _, m := range ms {
		got = append(got, m.Device)
		if m.Index != len(got)-1 {
			t.Fatalf("Index 应与位置一致：%s Index %d", m.Device, m.Index)
		}
	}
	if want := []string{"P", "A", "B"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("顺序 %v，应为 %v", got, want)
	}
}

func TestMonitorAtHandlesNegativeOriginAndDeadZones(t *testing.T) {
	ms := append([]Monitor(nil), layout...)
	SortMonitors(ms)
	for _, tc := range []struct {
		x, y int
		want string
	}{
		{100, 100, "P"}, {-800, 0, "A"}, {-1, 599, "A"}, {0, 1500, "B"},
		{-400, 700, ""}, // 死区：A 下方、B 左边
		{5000, 100, ""},
	} {
		m, idx := MonitorAt(ms, tc.x, tc.y)
		if tc.want == "" {
			if idx != -1 {
				t.Errorf("(%d,%d) 不在任何屏上，却命中 %s", tc.x, tc.y, m.Device)
			}
			continue
		}
		if idx < 0 || m.Device != tc.want {
			t.Errorf("(%d,%d) 应命中 %s，实际 %s（idx %d）", tc.x, tc.y, tc.want, m.Device, idx)
		}
	}
}

func TestLocalPointSubtractsMonitorOrigin(t *testing.T) {
	if x, y := LocalPoint(layout[2], -800, 0); x != 0 || y != 0 {
		t.Fatalf("副屏 A 的左上角应为 (0,0)，实际 (%d,%d)", x, y)
	}
	if x, y := LocalPoint(layout[1], 960, 540); x != 960 || y != 540 {
		t.Fatalf("主屏中心应为 (960,540)，实际 (%d,%d)", x, y)
	}
}

func TestClampRect(t *testing.T) {
	bounds := Rect{X: -800, Y: 0, Width: 800, Height: 600}
	for _, tc := range []struct {
		name   string
		r      Rect
		want   Rect
		wantOK bool
	}{
		{"完全在内", Rect{X: -700, Y: 10, Width: 100, Height: 50}, Rect{X: -700, Y: 10, Width: 100, Height: 50}, true},
		{"最大化窗口多出的边框", Rect{X: -808, Y: -8, Width: 816, Height: 608}, Rect{X: -800, Y: 0, Width: 800, Height: 600}, true},
		{"横跨两屏的窗口", Rect{X: -400, Y: 0, Width: 1200, Height: 300}, Rect{X: -400, Y: 0, Width: 400, Height: 300}, true},
		{"完全在左邻屏", Rect{X: -2000, Y: 0, Width: 500, Height: 500}, Rect{}, false},
		{"只有一条边相接", Rect{X: 0, Y: 0, Width: 10, Height: 10}, Rect{}, false},
	} {
		got, ok := ClampRect(tc.r, bounds)
		if ok != tc.wantOK || got != tc.want {
			t.Errorf("%s：ClampRect = %+v, %v；应为 %+v, %v", tc.name, got, ok, tc.want, tc.wantOK)
		}
	}
}

func TestReconcileAgainstMonitorChanges(t *testing.T) {
	monitors := []Monitor{{Device: "P"}, {Device: "A"}}
	roster := []*overlay{{Name: "capture", Device: "P"}, {Name: "capture-2", Device: "A"}}
	if create, destroy := reconcile(roster, monitors); len(create) != 0 || len(destroy) != 0 {
		t.Fatalf("没变化时不应增删：%v %v", create, destroy)
	}
	// 拔掉 A、插入 B：销毁 capture-2，为 B 建窗。
	create, destroy := reconcile(roster, []Monitor{{Device: "P"}, {Device: "B"}})
	if len(create) != 1 || create[0].Device != "B" || len(destroy) != 1 || destroy[0] != "capture-2" {
		t.Fatalf("换屏后对账不对：create %v destroy %v", create, destroy)
	}
	// 同一块屏换了窗口（保活窗被用户关掉再重建）：设备名能对上就不算变化。
	if create, destroy := reconcile([]*overlay{{Name: "capture-9", Device: "A"}}, []Monitor{{Device: "A"}}); len(create) != 0 || len(destroy) != 0 {
		t.Fatalf("窗口名变化不该触发增删：%v %v", create, destroy)
	}
	// 两轮之间改了分辨率 / 缩放比 / 排列（设备名没变）：不增不删，但条目要换成显示器当前的几何——
	// 贴屏与选焦点屏都用它，停在首建那一轮的值遮罩就盖不满那块屏。
	roster = []*overlay{{Name: "capture", Device: "P", Monitor: Monitor{Device: "P", Width: 1920, Height: 1080}}}
	if create, destroy := reconcile(roster, []Monitor{{Device: "P", X: -2560, Width: 2560, Height: 1440, Scale: 1.5}}); len(create) != 0 || len(destroy) != 0 {
		t.Fatalf("只改分辨率不该增删：%v %v", create, destroy)
	}
	if m := roster[0].Monitor; m.Width != 2560 || m.X != -2560 || m.Scale != 1.5 {
		t.Fatalf("对得上的条目应刷新成当前几何：%+v", m)
	}
}

// ---- BMP ----

func TestBMPHeaderLayout(t *testing.T) {
	h := bmpHeader(4, 3)
	if len(h) != 66 {
		t.Fatalf("头长 %d，应为 66", len(h))
	}
	if h[0] != 'B' || h[1] != 'M' {
		t.Fatal("文件魔数不对")
	}
	if got := binary.LittleEndian.Uint32(h[2:]); got != 66+4*3*4 {
		t.Fatalf("文件大小 %d", got)
	}
	if got := binary.LittleEndian.Uint32(h[10:]); got != 66 {
		t.Fatalf("像素偏移 %d，应为 66", got)
	}
	if got := binary.LittleEndian.Uint32(h[14:]); got != 40 {
		t.Fatalf("信息头大小 %d", got)
	}
	if w, hh := binary.LittleEndian.Uint32(h[18:]), binary.LittleEndian.Uint32(h[22:]); w != 4 || hh != 3 {
		t.Fatalf("宽高 %dx%d", w, hh)
	}
	if bc := binary.LittleEndian.Uint16(h[28:]); bc != 32 {
		t.Fatalf("位深 %d", bc)
	}
	if comp := binary.LittleEndian.Uint32(h[30:]); comp != biBitFields {
		t.Fatalf("压缩方式 %d，应为 BI_BITFIELDS", comp)
	}
	if r, g, b := binary.LittleEndian.Uint32(h[54:]), binary.LittleEndian.Uint32(h[58:]), binary.LittleEndian.Uint32(h[62:]); r != 0x00FF0000 || g != 0x0000FF00 || b != 0x000000FF {
		t.Fatalf("颜色掩码 %#x %#x %#x", r, g, b)
	}
}

// bmpBytes 把自下而上存放的 BGRA 像素拼成一份完整 BMP（测试用：主程序走零拷贝的头 + 像素两段写）。
func bmpBytes(bgra []byte, width, height int) ([]byte, error) {
	if width <= 0 || height <= 0 {
		return nil, errors.New("BMP 尺寸无效")
	}
	if len(bgra) != width*height*4 {
		return nil, fmt.Errorf("像素缓冲与尺寸不匹配（%dx%d，%d 字节）", width, height, len(bgra))
	}
	out := make([]byte, 0, bmpFileHeaderSize+bmpInfoHeaderSize+bmpMaskBytes+len(bgra))
	out = append(out, bmpHeader(width, height)...)
	return append(out, bgra...), nil
}

func TestBMPBytesAppendsPixelsVerbatim(t *testing.T) {
	// 2×2，自下而上（内存第一行是图片最下面一行）。BGRA；第 4 字节是 DIB 里未定义的值，
	// 因为头里只声明了 R/G/B 三个掩码，它不参与解码，所以原样透传、不在 Go 侧逐像素改写。
	pix := []byte{
		0, 0, 255, 7, 0, 255, 0, 9, // 底行：左红、右绿
		255, 0, 0, 3, 255, 255, 255, 1, // 顶行：左蓝、右白
	}
	raw, err := bmpBytes(pix, 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) != 66+len(pix) || !bytes.Equal(raw[:66], bmpHeader(2, 2)) || !bytes.Equal(raw[66:], pix) {
		t.Fatalf("BMP 应是 66 字节头 + 原样像素：len %d", len(raw))
	}
	for _, bad := range []struct {
		pix  []byte
		w, h int
	}{
		{pix, 3, 2}, {pix, 2, 3}, {nil, 0, 0},
	} {
		if _, err := bmpBytes(bad.pix, bad.w, bad.h); err == nil {
			t.Errorf("尺寸 %dx%d 与缓冲不匹配时应报错", bad.w, bad.h)
		}
	}
}

// ---- 设置与热键 ----

func TestNormalizeHotkey(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"Ctrl+Alt+X", "Ctrl+Alt+X"},
		{" ctrl + alt + x ", "Ctrl+Alt+X"},         // 大小写与空白
		{"Alt+Ctrl+Shift+F5", "Ctrl+Alt+Shift+F5"}, // 修饰键固定排序
		{"control+shift+1", "Ctrl+Shift+1"},
		{"Win+Shift+S", "Shift+Super+S"},
		{"F1", "F1"},    // 裸 F 键允许
		{"F24", "F24"},  // 上界
		{"Ctrl++X", ""}, // 连续加号
		{"X", ""},       // 裸字母会被全局抢占
		{"9", ""},
		{"Ctrl", ""},     // 只有修饰键
		{"Ctrl+X+Y", ""}, // 两个按键
		{"X+Ctrl", ""},   // 按键必须在最后
		{"Ctrl+F25", ""},
		{"Ctrl+Alt+Del", ""}, // 只认字母 / 数字 / F 键
		{"", ""},
	} {
		if got := NormalizeHotkey(tc.in); got != tc.want {
			t.Errorf("NormalizeHotkey(%q) = %q，应为 %q", tc.in, got, tc.want)
		}
	}
}

func TestNormalizeSettingsFallsBackOnClash(t *testing.T) {
	base := Settings{Enabled: true, Hotkey: "shift+ctrl+b", SaveDir: ` D:\shots `, CopyOnSave: true}
	got := NormalizeSettings(base, "Ctrl+Alt+A", "Ctrl+Alt+T", "Ctrl+Alt+D")
	if got != (Settings{Enabled: true, Hotkey: "Ctrl+Shift+B", SaveDir: `D:\shots`, CopyOnSave: true}) {
		t.Fatalf("归一结果不对：%+v", got)
	}
	// 与本应用其它全局热键撞车、或写法不合法：回落默认键，其余设置不受影响。
	for _, hotkey := range []string{"ctrl+alt+t", " nonsense ", ""} {
		got := NormalizeSettings(Settings{Enabled: false, Hotkey: hotkey, SaveDir: `D:\x`}, "Ctrl+Alt+T")
		if got.Hotkey != DefaultHotkey || got.Enabled || got.SaveDir != `D:\x` {
			t.Errorf("热键 %q 应回落默认：%+v", hotkey, got)
		}
	}
}

// TestCaptureConfigParity 钉住 config.json `capture` 段在 appconfig 与引擎两侧的一致性：
// 磁盘形状归 appconfig、取值归 screencap，这里保证四个键名与 Go 字段一一对应，
// 改了任何一侧的 json tag 而不改另一侧就会红（MarketSource 的 parity 测试同款）。
func TestCaptureConfigParity(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "appconfig", "appconfig.go"))
	if err != nil {
		t.Fatal(err)
	}
	start := bytes.Index(raw, []byte("type Capture struct"))
	if start < 0 {
		t.Fatal("appconfig.go 里找不到 type Capture struct")
	}
	body := raw[start:]
	if end := bytes.Index(body, []byte("\n}")); end >= 0 {
		body = body[:end]
	}
	for _, tag := range []string{`json:"enabled,omitempty"`, `json:"hotkey,omitempty"`, `json:"saveDir,omitempty"`, `json:"copyOnSave,omitempty"`} {
		if !bytes.Contains(body, []byte(tag)) {
			t.Errorf("appconfig.Capture 缺 json tag %s（screencap.Settings 的四个键是 enabled / hotkey / saveDir / copyOnSave）", tag)
		}
	}
}

// ---- 导出 ----

func TestDecodeDataURL(t *testing.T) {
	png := tinyPNG(t)
	raw, err := DecodeDataURL(png)
	if err != nil || !bytes.HasPrefix(raw, []byte("\x89PNG\r\n\x1a\n")) {
		t.Fatalf("合法 data URL 解码失败：err %v len %d", err, len(raw))
	}
	for _, bad := range []string{"", "data:image/png;base64", "data:image/png;base64,!!!!", "data:image/png;base64,AAAA"} {
		if _, err := DecodeDataURL(bad); err == nil {
			t.Errorf("%q 应报错", bad)
		}
	}
}

func TestSafeBaseName(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"shot", "shot"},
		{"a/b\\c:d*e?f\"g<h>i|j", "abcdefghij"}, // Windows 非法字符与路径分隔符
		{"错误窗口.png", "错误窗口"},                    // 自带扩展名
		{"photo.JPG", "photo"},
		{"  trailing. . ", "trailing"}, // 结尾的点与空格
		{"...", "fallback"},            // 清洗后为空
		{"<>/\\", "fallback"},          // 全是非法字符
		{"line1\nline2", "line1line2"}, // 控制字符
		{"CON", "_CON"},                // 设备保留名
		{"nul.txt", "_nul.txt"},        // 带扩展名的写法同样是设备
		{"Com1.png", "_Com1"},          // 先剥掉图片扩展名再判
		{"lpt9", "_lpt9"},
		{"console.png", "console"}, // 只是前缀相同，不算
		{"com0", "com0"},           // 序号不在 1–9 内
		{"aux.截图", "_aux.截图"},
	} {
		if got := SafeBaseName(tc.in, "fallback"); got != tc.want {
			t.Errorf("SafeBaseName(%q) = %q，应为 %q", tc.in, got, tc.want)
		}
	}
	if SafeBaseName("", "fallback") != "fallback" {
		t.Fatal("空提示名应回落 fallback")
	}
	long := SafeBaseName(string(bytes.Repeat([]byte("字"), maxBaseNameRunes+20)), "x")
	if n := len([]rune(long)); n != maxBaseNameRunes {
		t.Fatalf("超长提示名应截到 %d 字，实际 %d", maxBaseNameRunes, n)
	}
}

func TestScreenshotName(t *testing.T) {
	if got := ScreenshotName(testTime); got != "CaDt-DataLens 截图 2026-12-20 153000" {
		t.Fatalf("默认文件名 %q", got)
	}
}

func TestUniqueFilename(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.png"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	first := UniqueFilename(dir, "a", ".png")
	if filepath.Base(first) != "a (2).png" {
		t.Fatalf("重名应加 (2)：%q", first)
	}
	if got := UniqueFilename(filepath.Join(dir, "nope"), "a", ".png"); filepath.Base(got) != "a.png" {
		t.Fatalf("目录还不存在时首个候选即可用：%q", got)
	}
	if _, err := os.Stat(first); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("UniqueFilename 只探测，不该创建文件")
	}
	// 探测报的是别的错（这里是 Windows 的非法文件名；断开的网络路径、没盘的光驱同理）：
	// 不能当成「已存在」一路试到上限——每次探测都在等一个不可达的设备。直接返回首个候选。
	if got := UniqueFilename(dir, "a<b", ".png"); filepath.Base(got) != "a<b.png" {
		t.Fatalf("探测出错时应直接返回首个候选：%q", got)
	}
}
