//go:build windows

package screencap

// 真实桌面的集成测试：枚举显示器、抓真实屏幕、取鼠标位置、识别屏幕上的窗口。
// 只校验尺寸与耗时，不把任何像素写盘。-short 或设置 CADT_SKIP_SCREEN_TESTS 时跳过。
//
// 这些测试同时是方案（docs/unfinished-plans/screen-capture.md §4）的探针第 1 项：
// 「抓屏耗时」以 -v 跑出来的日志为准。

import (
	"os"
	"runtime"
	"testing"
	"time"
	"unsafe"
)

func skipWithoutDesktop(t *testing.T) {
	t.Helper()
	if testing.Short() || os.Getenv("CADT_SKIP_SCREEN_TESTS") != "" {
		t.Skip("跳过真实屏幕测试（-short 或 CADT_SKIP_SCREEN_TESTS）")
	}
}

// enterPerMonitorV2 把测试线程对齐成主程序的 DPI 感知级别：主程序靠清单是 PerMonitorV2，
// go test 进程默认不感知——枚举到的显示器是逻辑尺寸、抓到的帧也是系统缩放过的，量出的
// 耗时偏乐观。用的是抓屏路径自己的那一段（scLockPerMonitorV2Thread）。
// DPI 感知上下文是**线程级**的，而 t.Run 的子测试跑在另一个 goroutine（另一条 OS 线程）上：
// 子测试里直接碰 GDI 的，要在子测试里再调一次。
func enterPerMonitorV2(t *testing.T) {
	t.Helper()
	t.Cleanup(scLockPerMonitorV2Thread())
}

func TestWindowsMonitorsAndGrabEveryScreen(t *testing.T) {
	skipWithoutDesktop(t)
	enterPerMonitorV2(t)
	p := winPlatform{}
	monitors, err := p.Monitors()
	if err != nil {
		t.Fatalf("枚举显示器失败：%v", err)
	}
	if len(monitors) == 0 {
		t.Fatal("没有枚举到显示器")
	}
	SortMonitors(monitors)
	if !monitors[0].Primary {
		t.Fatalf("排序后首块应是主屏：%+v", monitors[0])
	}
	for _, m := range monitors {
		t.Logf("显示器 %d %s：(%d,%d) %dx%d 缩放 %.2f", m.Index, m.Device, m.X, m.Y, m.Width, m.Height, m.Scale)
	}

	// 逐屏抓（主程序里是各屏并行，这里是串行上界），每一屏都要能编码成 PNG、且不是整屏单色。
	total := time.Duration(0)
	megapixels := 0.0
	for _, m := range monitors {
		started := time.Now()
		frame, err := p.Grab(m, nil)
		if err != nil {
			t.Fatalf("抓 %s 失败：%v", m.Device, err)
		}
		elapsed := time.Since(started)
		total += elapsed
		megapixels += float64(frame.Width*frame.Height) / 1e6
		t.Logf("抓屏 %d %s：物理 %dx%d，%.1f 百万像素，耗时 %v", m.Index, m.Device, frame.Width, frame.Height,
			float64(frame.Width*frame.Height)/1e6, elapsed.Round(time.Millisecond))
		if frame.Width != m.Width || frame.Height != m.Height || len(frame.Pix) != frame.Width*frame.Height*4 {
			t.Fatalf("帧与显示器不符：%dx%d（%d 字节），显示器 %dx%d", frame.Width, frame.Height, len(frame.Pix), m.Width, m.Height)
		}
		pngData, err := encodeFramePNG(frame)
		if err != nil || len(pngData) == 0 {
			t.Fatalf("%s 的帧编码不成 PNG：%v", m.Device, err)
		}
		seen := map[byte]bool{}
		for i := 0; i < len(frame.Pix); i += 4099 {
			seen[frame.Pix[i]] = true
		}
		if len(seen) < 2 {
			t.Fatalf("%s 的抓屏结果近乎单色（%d 种字节值），可能抓到了黑帧", m.Device, len(seen))
		}
		// 复用缓冲：第二次抓同一块屏拿到同一块内存（热路径上不反复分配）。
		again, err := p.Grab(m, frame.Pix)
		if err != nil || &again.Pix[0] != &frame.Pix[0] {
			t.Fatalf("容量合适的缓冲应被原地复用：err %v", err)
		}
	}
	t.Logf("全部 %d 块显示器串行抓完：共 %.1f 百万像素，合计 %v（方案探针第 1 项的门槛是 4K 单屏 < 150ms）",
		len(monitors), megapixels, total.Round(time.Millisecond))
}

func TestWindowsGrabRejectsAbsurdSize(t *testing.T) {
	skipWithoutDesktop(t)
	_, err := winPlatform{}.Grab(Monitor{Device: "x", Width: 100000, Height: 100000}, nil)
	if err == nil {
		t.Fatal("超过面积上限的尺寸应报错，而不是照单分配")
	}
}

// 造测试光标与铺底色只在这一份测试里用，过程入口就不进生产文件。
var (
	procScFillRect           = scUser32.NewProc("FillRect")
	procScCreateBrush        = scGdi32.NewProc("CreateSolidBrush")
	procScCreateDIBSection   = scGdi32.NewProc("CreateDIBSection")
	procScCreateIconIndirect = scUser32.NewProc("CreateIconIndirect")
	procScDestroyCursor      = scUser32.NewProc("DestroyCursor")
)

// scPaintFill 是测试位图的底色：COLORREF 是 0x00BBGGRR，即 RGB(10, 20, 30)。
const scPaintFill = 0x001E140A

// scDPIContextUnaware 是 DPI_AWARENESS_CONTEXT_UNAWARE（-1）。
const scDPIContextUnaware = ^uintptr(0)

// scBitmapInfo2 是带两项颜色表的 BITMAPINFO（1 位 DIB 段要两项）。
type scBitmapInfo2 struct {
	Header scBitmapInfoHeader
	Colors [2]uint32
}

// scTestCursor 造一支尺寸与热点都确定的光标：w×h、整张不透明的纯白、热点在 (hotX, hotY)。
// 不用系统箭头——它的形状、柔边与大小随指针方案、指针大小和 DPI 变，钉不住「画在哪」。
func scTestCursor(t *testing.T, screen uintptr, w, h int, hotX, hotY uint32) uintptr {
	t.Helper()
	var color, mask uintptr
	t.Cleanup(func() {
		if color != 0 {
			procScDeleteObject.Call(color)
		}
		if mask != 0 {
			procScDeleteObject.Call(mask)
		}
	})
	// 颜色层：32 位 DIB 段（带 alpha），整张填成不透明的白。
	var cbi scBitmapInfo
	cbi.Header.Size = uint32(unsafe.Sizeof(cbi.Header))
	cbi.Header.Width, cbi.Header.Height = int32(w), int32(h)
	cbi.Header.Planes, cbi.Header.BitCount = 1, 32
	var bits *byte
	color, _, _ = procScCreateDIBSection.Call(screen, uintptr(unsafe.Pointer(&cbi)), scDIBRGB, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if color == 0 || bits == nil {
		t.Skip("建不了 32 位 DIB 段")
	}
	pix := unsafe.Slice(bits, w*h*4)
	for i := range pix {
		pix[i] = 255
	}
	// 掩码层：1 位 DIB 段，建出来全是零（像素全看 alpha）。
	var mbi scBitmapInfo2
	mbi.Header.Size = uint32(unsafe.Sizeof(mbi.Header))
	mbi.Header.Width, mbi.Header.Height = int32(w), int32(h)
	mbi.Header.Planes, mbi.Header.BitCount = 1, 1
	mbi.Header.ClrUsed = 2
	bits = nil
	mask, _, _ = procScCreateDIBSection.Call(screen, uintptr(unsafe.Pointer(&mbi)), scDIBRGB, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if mask == 0 {
		t.Skip("建不了 1 位 DIB 段")
	}
	ii := scIconInfo{HotX: hotX, HotY: hotY, Mask: mask, Color: color}
	cursor, _, _ := procScCreateIconIndirect.Call(uintptr(unsafe.Pointer(&ii)))
	if cursor == 0 {
		t.Skip("造不出测试光标")
	}
	t.Cleanup(func() { procScDestroyCursor.Call(cursor) })
	return cursor
}

// scPainted 读回 mem 里 bmp 的像素，给出「与底色不同」的像素个数与包围盒（含端点）；一个都没有时 ok 为假。
func scPainted(t *testing.T, mem, bmp uintptr, w, h int) (count, x0, y0, x1, y1 int, ok bool) {
	t.Helper()
	// 读回像素（与 Grab 同款：GetDIBits；行序自下而上、BGRA）。
	pix := make([]byte, w*h*4)
	var bi scBitmapInfo
	bi.Header.Size = uint32(unsafe.Sizeof(bi.Header))
	bi.Header.Width, bi.Header.Height = int32(w), int32(h)
	bi.Header.Planes, bi.Header.BitCount = 1, 32
	if rows, _, _ := procScGetDIBits.Call(mem, bmp, 0, uintptr(h), uintptr(unsafe.Pointer(&pix[0])),
		uintptr(unsafe.Pointer(&bi)), scDIBRGB); rows == 0 {
		t.Fatal("读不回位图像素")
	}
	x0, y0, x1, y1 = w, h, -1, -1
	for row := 0; row < h; row++ {
		y := h - 1 - row
		for x := 0; x < w; x++ {
			i := (row*w + x) * 4
			if pix[i] == 30 && pix[i+1] == 20 && pix[i+2] == 10 { // 底色 RGB(10, 20, 30)
				continue
			}
			count++
			x0, y0, x1, y1 = min(x0, x), min(y0, y), max(x1, x), max(y1, y)
		}
	}
	return count, x0, y0, x1, y1, count > 0
}

// scOnUnawareThread 在一条「不感知 DPI」的 OS 线程上同步跑 fn：fn 要用抓屏路径自己的那一段
// （scLockPerMonitorV2Thread）才回到 PerMonitorV2。这样测的是「不管调用方线程原来是什么上下文，
// 抓屏路径都把它对齐了」，而不是碰巧跑在一条已经对齐好的线程上。
func scOnUnawareThread(fn func()) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := procScSetThreadDpiContext.Find(); err != nil {
		fn()
		return
	}
	previous, _, _ := procScSetThreadDpiContext.Call(scDPIContextUnaware)
	defer procScSetThreadDpiContext.Call(previous)
	fn()
}

// TestDrawCursorIconPaintsPixels 指针入图真的把光标画到了热点上：把一支尺寸与热点都确定的光标
// （24×40、全不透明、热点 (3, 5)）画到一张纯色位图上，读回像素，变色区域必须恰好是
// 「左上角 = 热点 − 热点偏移、尺寸 = 光标原尺寸」的那块矩形——原点算错、被 DPI 虚拟化缩放、
// 整只在屏外却画了，都会在这里红。真机用例只验得出「不崩、尺寸对」，验不出指针到底画没画上、画在哪。
// 不依赖桌面内容与用户的指针方案，所以 -short 也跑。
func TestDrawCursorIconPaintsPixels(t *testing.T) {
	enterPerMonitorV2(t)
	const w, h = 96, 96
	const cw, ch, hotX, hotY = 24, 40, 3, 5
	screen, _, _ := procScGetDC.Call(0)
	if screen == 0 {
		t.Skip("取不到屏幕 DC（没有交互式桌面）")
	}
	defer procScReleaseDC.Call(0, screen)
	cursor := scTestCursor(t, screen, cw, ch, hotX, hotY)

	tests := []struct {
		name           string
		px, py         int // 热点在这块「屏」上的位置
		wantX0, wantY0 int // 变色区域的包围盒（含端点）
		wantX1, wantY1 int
		wantCount      int // 变色像素个数；0 = 整只在屏外，不该画
	}{
		{"热点在屏中间：整张落在 热点 − (3, 5) 处", 20, 24, 17, 19, 40, 58, cw * ch},
		{"热点在屏左上角：露出来的那部分照画，GDI 自己裁", 0, 0, 0, 0, cw - hotX - 1, ch - hotY - 1, (cw - hotX) * (ch - hotY)},
		{"整只在屏外：不画", w + 300, 24, 0, 0, 0, 0, 0},
	}
	// 从一条「不感知 DPI」的线程进入，走抓屏路径自己那一段回到 PerMonitorV2——不这样对齐的话，不感知 DPI 的
	// 线程上 GetIconInfo 给的是缩放过的副本（实测 150% 下连热点一起缩成 2/3）。GDI 对象在这同一段里建、用、删。
	scOnUnawareThread(func() {
		defer scLockPerMonitorV2Thread()()
		mem, _, _ := procScCreateCompatibleDC.Call(screen)
		if mem == 0 {
			t.Skip("建不了内存 DC")
		}
		defer procScDeleteDC.Call(mem)
		bmp, _, _ := procScCreateCompatBitmap.Call(screen, w, h)
		if bmp == 0 {
			t.Skip("建不了位图")
		}
		defer procScDeleteObject.Call(bmp)
		brush, _, _ := procScCreateBrush.Call(scPaintFill)
		if brush == 0 {
			t.Skip("建不了画刷")
		}
		defer procScDeleteObject.Call(brush)
		previous, _, _ := procScSelectObject.Call(mem, bmp)
		if previous == 0 {
			t.Skip("位图选不进内存 DC")
		}
		defer procScSelectObject.Call(mem, previous)
		full := scRect{Right: w, Bottom: h}

		for _, tt := range tests {
			// 每个用例重新铺底色，再画、读回。
			procScFillRect.Call(mem, uintptr(unsafe.Pointer(&full)), brush)
			scDrawCursorIcon(mem, Monitor{Width: w, Height: h}, cursor, tt.px, tt.py)
			// GetDIBits 的文档要求位图此刻不在任何 DC 里。
			procScSelectObject.Call(mem, previous)
			count, x0, y0, x1, y1, ok := scPainted(t, mem, bmp, w, h)
			procScSelectObject.Call(mem, bmp)
			switch {
			case tt.wantCount == 0 && ok:
				t.Errorf("%s：整只在屏外的光标不该画，实际画了 %d 个像素：(%d, %d)–(%d, %d)", tt.name, count, x0, y0, x1, y1)
			case tt.wantCount > 0 && !ok:
				t.Errorf("%s：画了光标之后一个像素都没变——指针根本没画上", tt.name)
			case tt.wantCount > 0 && (count != tt.wantCount || x0 != tt.wantX0 || y0 != tt.wantY0 || x1 != tt.wantX1 || y1 != tt.wantY1):
				t.Errorf("%s：画出的区域是 %d 个像素、包围盒 (%d, %d)–(%d, %d)；want %d 个像素、(%d, %d)–(%d, %d)",
					tt.name, count, x0, y0, x1, y1, tt.wantCount, tt.wantX0, tt.wantY0, tt.wantX1, tt.wantY1)
			}
		}
	})
}

// TestWindowsGrabWithCursor 带鼠标指针抓真实屏幕：不崩、帧与显示器同尺寸、能编码成 PNG。指针此刻在不在
// 这块屏上、是不是显示着都不影响——抓不到指针只是画面里没有它。
func TestWindowsGrabWithCursor(t *testing.T) {
	skipWithoutDesktop(t)
	enterPerMonitorV2(t)
	p := winPlatform{}
	monitors, err := p.Monitors()
	if err != nil || len(monitors) == 0 {
		t.Fatalf("枚举显示器失败：%v（%d 块）", err, len(monitors))
	}
	SortMonitors(monitors)
	m := monitors[0]
	frame, err := p.GrabWithCursor(m, nil)
	if err != nil {
		t.Fatalf("带指针抓 %s 失败：%v", m.Device, err)
	}
	if frame.Width != m.Width || frame.Height != m.Height || len(frame.Pix) != m.Width*m.Height*4 {
		t.Fatalf("帧与显示器不符：%dx%d（%d 字节），显示器 %dx%d", frame.Width, frame.Height, len(frame.Pix), m.Width, m.Height)
	}
	if _, err := encodeFramePNG(frame); err != nil {
		t.Fatalf("带指针的帧编码不成 PNG：%v", err)
	}
	// 缓冲照常原地复用。
	again, err := p.GrabWithCursor(m, frame.Pix)
	if err != nil || &again.Pix[0] != &frame.Pix[0] {
		t.Fatalf("容量合适的缓冲应被原地复用：err %v", err)
	}

	// DPI 感知是线程级的：调用方落在一条不感知 DPI 的线程上（主程序里靠清单不会，但抓屏路径不为此赌运气）时，
	// 枚举到的显示器与抓到的帧仍是物理像素——平台层自己把线程对齐到 PerMonitorV2（scLockPerMonitorV2Thread）。
	var virtual []Monitor
	var virtualErr error
	scOnUnawareThread(func() { virtual, virtualErr = p.Monitors() })
	if virtualErr != nil || len(virtual) != len(monitors) {
		t.Fatalf("不感知 DPI 的线程上枚举显示器：%v（%d 块，PerMonitorV2 下 %d 块）", virtualErr, len(virtual), len(monitors))
	}
	SortMonitors(virtual)
	for i := range monitors {
		if virtual[i].Device != monitors[i].Device || virtual[i].Width != monitors[i].Width || virtual[i].Height != monitors[i].Height {
			t.Fatalf("不感知 DPI 的线程上枚举到的 %s 是 %dx%d，物理尺寸应为 %dx%d", monitors[i].Device, virtual[i].Width, virtual[i].Height, monitors[i].Width, monitors[i].Height)
		}
	}
	var unaware Frame
	var unawareErr error
	scOnUnawareThread(func() { unaware, unawareErr = p.GrabWithCursor(m, nil) })
	if unawareErr != nil || unaware.Width != m.Width || unaware.Height != m.Height || len(unaware.Pix) != m.Width*m.Height*4 {
		t.Fatalf("不感知 DPI 的线程上抓到的帧应仍是物理尺寸 %dx%d：err %v，帧 %dx%d（%d 字节）",
			m.Width, m.Height, unawareErr, unaware.Width, unaware.Height, len(unaware.Pix))
	}
}

// TestCursorOrigin 指针热点的虚拟桌面坐标 → 本屏位图里的绘制原点；整只指针在屏外的不画。
func TestCursorOrigin(t *testing.T) {
	main := Monitor{Device: `\\.\DISPLAY1`, X: 0, Y: 0, Width: 1920, Height: 1080}
	left := Monitor{Device: `\\.\DISPLAY2`, X: -1280, Y: 100, Width: 1280, Height: 1024}
	// 箭头光标的热点在左上角附近；I 形光标的热点在正中。
	arrow, iBeam := int32(0), int32(8)
	tests := []struct {
		name   string
		m      Monitor
		px, py int
		hot    int32
		wantX  int
		wantY  int
		wantOK bool
	}{
		{"主屏正中，箭头", main, 960, 540, arrow, 960, 540, true},
		{"主屏正中，I 形（热点在图中间，原点上移左移）", main, 960, 540, iBeam, 952, 532, true},
		{"副屏在主屏左侧：原点为负，换算到副屏本地", left, -640, 612, arrow, 640, 512, true},
		{"指针贴着屏的左上角：原点为负也照画，GDI 自己裁", main, 0, 0, arrow, 0, 0, true},
		{"指针在另一块屏上：不画，原点归零", main, -640, 612, arrow, 0, 0, false},
		{"指针离屏边不到一只光标的距离：还画（会露出一半）", left, -1, 110, arrow, 1279, 10, true},
		{"指针远在屏外下方", main, 960, 5000, arrow, 0, 0, false},
		{"指针远在屏外右方", main, 100000, 540, arrow, 0, 0, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			x, y, ok := cursorOrigin(tt.m, tt.px, tt.py, tt.hot, tt.hot)
			if x != tt.wantX || y != tt.wantY || ok != tt.wantOK {
				t.Fatalf("cursorOrigin = (%d, %d, %v), want (%d, %d, %v)", x, y, ok, tt.wantX, tt.wantY, tt.wantOK)
			}
		})
	}
}

func TestWindowsCursorPositionAndRegion(t *testing.T) {
	skipWithoutDesktop(t)
	enterPerMonitorV2(t)
	p := winPlatform{}
	x, y, err := p.CursorPosition()
	if err != nil {
		t.Fatalf("取鼠标位置失败：%v", err)
	}
	monitors, err := p.Monitors()
	if err != nil {
		t.Fatal(err)
	}
	SortMonitors(monitors)
	m, idx := MonitorAt(monitors, x, y)
	if idx < 0 {
		t.Skipf("鼠标 (%d,%d) 不在任何显示器上", x, y)
	}
	// 取主屏中心点：那里至少有桌面窗口（Progman / WorkerW）接着，区域识别应命中，
	// 且命中的矩形与显示器清单在同一套物理坐标系里。
	cx, cy := monitors[0].X+monitors[0].Width/2, monitors[0].Y+monitors[0].Height/2
	r, ok := p.RegionAt(cx, cy, func(uintptr) bool { return false })
	if !ok || r.Empty() || !r.Contains(cx, cy) {
		t.Fatalf("主屏中心 (%d,%d) 的区域识别应命中一个包含该点的窗口：%+v ok %v", cx, cy, r, ok)
	}
	t.Logf("鼠标 (%d,%d) 在 %s 上；主屏中心识别到窗口矩形 %+v", x, y, m.Device, r)
}
