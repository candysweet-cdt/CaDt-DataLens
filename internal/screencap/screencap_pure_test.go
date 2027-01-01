package screencap

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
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

// ---- PNG ----

// 固定的界面与连续色样本，不依赖桌面内容，同时报告跨 WebView 传输的字节量。
func BenchmarkEncodeCaptureFrame(b *testing.B) {
	for _, kind := range []string{"ui", "gradient"} {
		b.Run(kind, func(b *testing.B) {
			f := captureBenchmarkFrame(2560, 1440, kind)
			b.ReportAllocs()
			var size int
			for b.Loop() {
				data, err := encodeFramePNG(f)
				if err != nil {
					b.Fatal(err)
				}
				size = len(data)
			}
			b.ReportMetric(float64(size), "bytes/frame")
		})
	}
}

func captureBenchmarkFrame(w, h int, kind string) Frame {
	f := Frame{Width: w, Height: h, Pix: make([]byte, w*h*4)}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			i := (y*w + x) * 4
			v := byte(32 + (x/300+y/42)%3*9)
			if y%24 < 14 && x%300 < 210 && (x*7+y*13)%19 < 7 {
				v = byte(100 + (x^y)%128)
			}
			f.Pix[i], f.Pix[i+1], f.Pix[i+2] = v+8, v+4, v
			if kind == "gradient" {
				f.Pix[i], f.Pix[i+1], f.Pix[i+2] = byte(x*y/8192), byte(x/13+y/9), byte((x*x+y*y)/16384)
			}
			f.Pix[i+3] = byte(i)
		}
	}
	return f
}

func TestCapturePNGScanlines(t *testing.T) {
	for _, size := range [][2]int{{1, 1}, {1, 131}, {257, 145}, {3840, 5}} {
		f := captureBenchmarkFrame(size[0], size[1], "gradient")
		original := bytes.Clone(f.Pix)
		data, err := encodeFramePNG(f)
		if err != nil {
			t.Fatal(err)
		}
		img, err := png.Decode(bytes.NewReader(data))
		if err != nil || img.Bounds() != image.Rect(0, 0, f.Width, f.Height) || !bytes.Equal(original, f.Pix) {
			t.Fatalf("%v 编码改变了原图、尺寸或无法解码: %v", size, err)
		}
		for y := 0; y < f.Height; y++ {
			for x := 0; x < f.Width; x++ {
				i := ((f.Height-1-y)*f.Width + x) * 4
				r, g, b, a := img.At(x, y).RGBA()
				if byte(r>>8) != original[i+2] || byte(g>>8) != original[i+1] || byte(b>>8) != original[i] || a != 0xffff {
					t.Fatalf("%v 像素 (%d, %d) 不符", size, x, y)
				}
			}
		}
	}
}

func TestEncodeFramePNGFlipsRowsSwapsBGRAndForcesOpaque(t *testing.T) {
	// 2×2，自下而上（内存第一行是图片最下面一行）。BGRA；第 4 字节是 DIB 里未定义的值，
	// 编码时必须强制 alpha=255，不能被 WebView 当成半透明像素。
	pix := []byte{
		0, 0, 255, 7, 0, 255, 0, 9, // 底行：左红、右绿
		255, 0, 0, 3, 255, 255, 255, 1, // 顶行：左蓝、右白
	}
	raw, err := encodeFramePNG(Frame{Pix: pix, Width: 2, Height: 2})
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(raw, []byte("\x89PNG\r\n\x1a\n")) {
		t.Fatalf("产物不是 PNG：%x", raw[:8])
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("PNG 解码失败：%v", err)
	}
	if b := img.Bounds(); b.Dx() != 2 || b.Dy() != 2 {
		t.Fatalf("解码尺寸 %dx%d，应为 2x2", b.Dx(), b.Dy())
	}
	want := map[image.Point]colorRGBA{
		{0, 0}: {0, 0, 255, 255}, {1, 0}: {255, 255, 255, 255}, // 顶行：左蓝、右白
		{0, 1}: {255, 0, 0, 255}, {1, 1}: {0, 255, 0, 255}, // 底行：左红、右绿
	}
	for pt, w := range want {
		r, g, b, a := img.At(pt.X, pt.Y).RGBA()
		got := colorRGBA{uint8(r >> 8), uint8(g >> 8), uint8(b >> 8), uint8(a >> 8)}
		if got != w {
			t.Errorf("像素 (%d,%d) = %+v，应为 %+v", pt.X, pt.Y, got, w)
		}
	}
}

type colorRGBA struct{ r, g, b, a uint8 }

func TestEncodeFramePNGRejectsInvalidFrames(t *testing.T) {
	pix := make([]byte, 16)
	for _, tc := range []struct {
		f   Frame
		sub string
	}{
		{Frame{Pix: pix, Width: 3, Height: 2}, "不一致"},
		{Frame{Pix: pix, Width: 2, Height: 3}, "不一致"},
		{Frame{Pix: nil, Width: 0, Height: 0}, "尺寸无效"},
		{Frame{Pix: nil, Width: 100000, Height: 100000}, "尺寸无效"},
	} {
		if _, err := encodeFramePNG(tc.f); err == nil || !strings.Contains(err.Error(), tc.sub) {
			t.Errorf("帧 %+v 应报含 %q 的错误，实际 %v", tc.f, tc.sub, err)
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
	base := Settings{Enabled: true, Hotkey: "shift+ctrl+b", SaveDir: ` D:\shots `, CopyOnSave: true, IncludeCursor: true, RememberSelection: true}
	got := NormalizeSettings(base, "Ctrl+Alt+A", "Ctrl+Alt+T", "Ctrl+Alt+D")
	if got != (Settings{Enabled: true, Hotkey: "Ctrl+Shift+B", SaveDir: `D:\shots`, CopyOnSave: true, IncludeCursor: true, RememberSelection: true}) {
		t.Fatalf("归一结果不对：%+v", got)
	}
	// 与本应用其它全局热键撞车、或写法不合法：回落默认键，其余设置不受影响。
	for _, hotkey := range []string{"ctrl+alt+t", " nonsense ", ""} {
		got := NormalizeSettings(Settings{Enabled: false, Hotkey: hotkey, SaveDir: `D:\x`}, "Ctrl+Alt+T")
		if got.Hotkey != DefaultHotkey || got.Enabled || got.SaveDir != `D:\x` {
			t.Errorf("热键 %q 应回落默认：%+v", hotkey, got)
		}
	}
	// 缺省：记住上次选区与指针入图都关——一进截图就带着上次的框反而挡着重新选区（2026-12-27 实机反馈），指针入图教程才需要。
	if def := DefaultSettings(); def.RememberSelection || def.IncludeCursor {
		t.Fatalf("默认值不对：%+v", def)
	}
	// 没写这一项（旧配置 / 手写配置）时 ReadSettings 路径给出的也是关：默认值只有 DefaultSettings 一处。
	if got := NormalizeSettings(Settings{}); got.RememberSelection {
		t.Fatalf("没写 rememberSelection 时应按默认（关），得到 %+v", got)
	}
	// 文字识别的后端名去空白；超长的当没选。
	if got := NormalizeSettings(Settings{OCRChoice: " backend-2 "}); got.OCRChoice != "backend-2" {
		t.Fatalf("OCRChoice = %q，应去掉首尾空白", got.OCRChoice)
	}
	if got := NormalizeSettings(Settings{OCRChoice: strings.Repeat("a", ocrChoiceMax+1)}); got.OCRChoice != "" {
		t.Fatalf("超长的 OCRChoice 应归一成空，得到 %q", got.OCRChoice)
	}
}

// TestValidateSaveOptions 保存目录要么留空（每次弹对话框），要么是绝对路径；目录不存在不算错（保存时会建）。
func TestValidateSaveOptions(t *testing.T) {
	tests := []struct {
		name    string
		in      SaveOptions
		want    SaveOptions
		wantErr error // nil 或 errors.Is 判定的哨兵
	}{
		{"留空", SaveOptions{SaveDir: "   ", CopyOnSave: true}, SaveOptions{SaveDir: "", CopyOnSave: true}, nil},
		{"绝对路径并去掉首尾空白", SaveOptions{SaveDir: ` D:\shots\a `, RememberSelection: true}, SaveOptions{SaveDir: `D:\shots\a`, RememberSelection: true}, nil},
		{"还不存在的目录也行", SaveOptions{SaveDir: `D:\还没建\截图`}, SaveOptions{SaveDir: `D:\还没建\截图`}, nil},
		{"相对路径拒绝", SaveOptions{SaveDir: `shots\a`}, SaveOptions{SaveDir: `shots\a`}, ErrSaveDirRelative},
		{"只有盘符跟相对部分也算相对", SaveOptions{SaveDir: `D:shots`}, SaveOptions{SaveDir: `D:shots`}, ErrSaveDirRelative},
		{"超长拒绝", SaveOptions{SaveDir: `D:\` + strings.Repeat("a", saveDirMax)}, SaveOptions{SaveDir: `D:\` + strings.Repeat("a", saveDirMax)}, errAny},
		{"含 NUL 拒绝", SaveOptions{SaveDir: "D:\\a\x00b"}, SaveOptions{SaveDir: "D:\\a\x00b"}, errAny},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ValidateSaveOptions(tt.in)
			if got != tt.want {
				t.Fatalf("归一结果 = %+v, want %+v", got, tt.want)
			}
			switch {
			case tt.wantErr == nil && err != nil:
				t.Fatalf("不该出错：%v", err)
			case tt.wantErr == errAny && err == nil:
				t.Fatal("应当出错")
			case tt.wantErr != nil && tt.wantErr != errAny && !errors.Is(err, tt.wantErr):
				t.Fatalf("err = %v, want %v", err, tt.wantErr)
			}
		})
	}
}

// errAny 是表驱动里「只要出错、不限定是哪个」的记号。
var errAny = errors.New("<any error>")

// TestCaptureConfigParity 钉住 config.json `capture` 段在 appconfig 与引擎两侧的一致性：
// 磁盘形状归 appconfig、取值归 screencap，这里保证每个键名与 Go 字段一一对应，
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
	for _, tag := range []string{
		`json:"enabled,omitempty"`, `json:"hotkey,omitempty"`, `json:"saveDir,omitempty"`, `json:"copyOnSave,omitempty"`,
		`json:"includeCursor,omitempty"`, `json:"rememberSelection,omitempty"`, `json:"ocrChoice,omitempty"`, `json:"lastSelection,omitempty"`,
	} {
		if !bytes.Contains(body, []byte(tag)) {
			t.Errorf("appconfig.Capture 缺 json tag %s（与 screencap.Settings 的键一一对应）", tag)
		}
	}
	// 多出来的键也要对得上：appconfig 里每个 json 标签都得是上面列出的之一，免得哪天磁盘上多了个没人读的键。
	for _, m := range regexp.MustCompile(`json:"([A-Za-z]+)`).FindAllStringSubmatch(string(body), -1) {
		if !slices.Contains(captureConfigKeys, m[1]) {
			t.Errorf("appconfig.Capture 多出一个 screencap.Settings 不认识的键 %q", m[1])
		}
	}
}

var captureConfigKeys = []string{"enabled", "hotkey", "saveDir", "copyOnSave", "includeCursor", "rememberSelection", "ocrChoice", "lastSelection"}

// TestRestoreFor 记住的选区只回到它所在的那块屏，并钳到当前屏内：换过分辨率后被裁得太小就不恢复。
func TestRestoreFor(t *testing.T) {
	mainScreen := Monitor{Device: `\\.\DISPLAY1`, Width: 1000, Height: 800}
	otherScreen := Monitor{Device: `\\.\DISPLAY2`, X: -1000, Width: 1000, Height: 800}
	remembered := &CaptureSelection{Device: `\\.\DISPLAY1`, X: 100, Y: 50, Width: 600, Height: 400}
	tests := []struct {
		name string
		m    Monitor
		s    Settings
		want *CaptureRestore
	}{
		{"原样恢复", mainScreen, Settings{RememberSelection: true, LastSelection: remembered}, &CaptureRestore{100, 50, 600, 400}},
		{"不是记下的那块屏", otherScreen, Settings{RememberSelection: true, LastSelection: remembered}, nil},
		{"开关关着", mainScreen, Settings{LastSelection: remembered}, nil},
		{"没截过", mainScreen, Settings{RememberSelection: true}, nil},
		{"分辨率变小：裁掉出屏的部分", Monitor{Device: `\\.\DISPLAY1`, Width: 300, Height: 100}, Settings{RememberSelection: true, LastSelection: remembered},
			&CaptureRestore{100, 50, 200, 50}},
		{"整块都在屏外", Monitor{Device: `\\.\DISPLAY1`, Width: 50, Height: 50}, Settings{RememberSelection: true, LastSelection: remembered}, nil},
		{"负坐标（屏原点变了）裁到屏内", mainScreen, Settings{RememberSelection: true,
			LastSelection: &CaptureSelection{Device: `\\.\DISPLAY1`, X: -40, Y: -40, Width: 200, Height: 120}}, &CaptureRestore{0, 0, 160, 80}},
		{"选区本身太小", mainScreen, Settings{RememberSelection: true,
			LastSelection: &CaptureSelection{Device: `\\.\DISPLAY1`, X: 10, Y: 10, Width: 4, Height: 4}}, nil},
		{"数值离谱当没截过", mainScreen, Settings{RememberSelection: true,
			LastSelection: &CaptureSelection{Device: `\\.\DISPLAY1`, X: 1 << 62, Width: 600, Height: 400}}, nil},
		{"没有设备名", mainScreen, Settings{RememberSelection: true,
			LastSelection: &CaptureSelection{X: 10, Y: 10, Width: 600, Height: 400}}, nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := restoreFor(tt.m, NormalizeSettings(tt.s))
			if (got == nil) != (tt.want == nil) {
				t.Fatalf("restoreFor = %+v, want %+v", got, tt.want)
			}
			if got != nil && *got != *tt.want {
				t.Fatalf("restoreFor = %+v, want %+v", *got, *tt.want)
			}
		})
	}
}

// 帧元数据不带 restore 时整段省略（omitempty），页面按「没有要恢复的选区」处理。
func TestFrameInfoOmitsRestoreWhenAbsent(t *testing.T) {
	raw, err := json.Marshal(CaptureFrameInfo{SessionID: "s", Target: "capture", URL: "/__capture/ab.png"})
	if err != nil || bytes.Contains(raw, []byte("restore")) {
		t.Fatalf("没有上次选区时不该带 restore 字段：%s, err %v", raw, err)
	}
	raw, err = json.Marshal(CaptureFrameInfo{Restore: &CaptureRestore{1, 2, 3, 4}})
	if err != nil || !bytes.Contains(raw, []byte(`"restore":{"x":1,"y":2,"width":3,"height":4}`)) {
		t.Fatalf("restore 的 json 形状不对：%s, err %v", raw, err)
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
