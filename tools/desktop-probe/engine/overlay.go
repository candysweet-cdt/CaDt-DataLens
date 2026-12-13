//go:build windows

package engine

// overlay.go：屏幕反馈层演示（每台显示器独立四边呼吸边框 + 虚拟光标 + 点击涟漪 + HUD）。
// 分层窗口与点击穿透/捕获排除做法参考 claude-computer-use/internal/overlay（MIT，见 NOTICE.md）。

import (
	"fmt"
	"image"
	"image/color"
	"math"
	"os"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procRegisterClassExW      = user32.NewProc("RegisterClassExW")
	procCreateWindowExW       = user32.NewProc("CreateWindowExW")
	procDefWindowProcW        = user32.NewProc("DefWindowProcW")
	procDestroyWindow         = user32.NewProc("DestroyWindow")
	procShowWindow            = user32.NewProc("ShowWindow")
	procUpdateLayeredWindow   = user32.NewProc("UpdateLayeredWindow")
	procSetWindowDisplayAff   = user32.NewProc("SetWindowDisplayAffinity")
	procGetModuleHandleW      = kernel32.NewProc("GetModuleHandleW")
	procCreateDIBSection      = gdi32.NewProc("CreateDIBSection")
	procCreateFontW           = gdi32.NewProc("CreateFontW")
	procTextOutW              = gdi32.NewProc("TextOutW")
	procSetTextColor          = gdi32.NewProc("SetTextColor")
	procSetBkMode             = gdi32.NewProc("SetBkMode")
	procGetTextExtentPoint32W = gdi32.NewProc("GetTextExtentPoint32W")
)

const (
	wsPopup               = 0x80000000
	wsExLayered           = 0x00080000
	wsExTransparent       = 0x00000020
	wsExTopmost           = 0x00000008
	wsExToolWindow        = 0x00000080
	wsExNoActivate        = 0x08000000
	swShowNoActivate      = 4
	ulwAlpha              = 0x00000002
	acSrcAlpha            = 0x01
	wdaExcludeFromCapture = 0x00000011
	htTransparent         = ^uintptr(0)
	wmNcHitTest           = 0x0084
	wmEraseBkgnd          = 0x0014
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type blendFunction struct {
	BlendOp             byte
	BlendFlags          byte
	SourceConstantAlpha byte
	AlphaFormat         byte
}

type size struct{ Cx, Cy int32 }

var (
	overlayWndProc = windows.NewCallback(func(hwnd, msg, wparam, lparam uintptr) uintptr {
		switch msg {
		case wmNcHitTest:
			return htTransparent
		case wmEraseBkgnd:
			return 1
		}
		r, _, _ := procDefWindowProcW.Call(hwnd, msg, wparam, lparam)
		return r
	})
)

// overlayVisibleInCapture 供调试截图检查反馈层（跳过捕获排除）。
var overlayVisibleInCapture bool

var registerOverlayClass = sync.OnceValue(func() error {
	class, err := windows.UTF16PtrFromString("DesktopProbeOverlay")
	if err != nil {
		return err
	}
	instance, _, _ := procGetModuleHandleW.Call(0)
	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   overlayWndProc,
		hInstance:     instance,
		lpszClassName: class,
	}
	if r, _, e := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc))); r == 0 {
		return fmt.Errorf("RegisterClassExW 失败：%v", e)
	}
	return nil
})

type layeredSurface struct {
	w, h int
	dc   uintptr
	hbm  uintptr
	old  uintptr
	bits []byte
}

func newLayeredSurface(w, h int) (*layeredSurface, error) {
	screen, _, _ := procGetDC.Call(0)
	defer procReleaseDC.Call(0, screen)
	dc, _, _ := procCreateCompatibleDC.Call(screen)
	if dc == 0 {
		return nil, fmt.Errorf("CreateCompatibleDC 失败")
	}
	bi := bitmapInfo{Header: bitmapInfoHeader{
		Size: uint32(unsafe.Sizeof(bitmapInfoHeader{})), Width: int32(w), Height: -int32(h),
		Planes: 1, BitCount: 32, Compression: biRGB,
	}}
	var bits unsafe.Pointer
	hbm, _, e := procCreateDIBSection.Call(dc, uintptr(unsafe.Pointer(&bi)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if hbm == 0 || bits == nil {
		procDeleteDC.Call(dc)
		return nil, fmt.Errorf("CreateDIBSection 失败：%v", e)
	}
	old, _, _ := procSelectObject.Call(dc, hbm)
	return &layeredSurface{w: w, h: h, dc: dc, hbm: hbm, old: old, bits: unsafe.Slice((*byte)(bits), w*h*4)}, nil
}

func (s *layeredSurface) update(hwnd uintptr, x, y int32, img *image.RGBA) error {
	if img.Bounds().Dx() != s.w || img.Bounds().Dy() != s.h {
		return fmt.Errorf("图像与 surface 尺寸不一致")
	}
	premultiplyBGRA(s.bits, img)
	return s.present(hwnd, x, y, 255)
}

// 已经上传的位图可只改位置或透明度；常驻边框和虚拟光标无需逐帧重绘。
func (s *layeredSurface) present(hwnd uintptr, x, y int32, alpha byte) error {
	dst := point{X: x, Y: y}
	src := point{}
	sz := size{Cx: int32(s.w), Cy: int32(s.h)}
	bf := blendFunction{SourceConstantAlpha: alpha, AlphaFormat: acSrcAlpha}
	r, _, e := procUpdateLayeredWindow.Call(hwnd, 0, uintptr(unsafe.Pointer(&dst)), uintptr(unsafe.Pointer(&sz)),
		s.dc, uintptr(unsafe.Pointer(&src)), 0, uintptr(unsafe.Pointer(&bf)), ulwAlpha)
	if r == 0 {
		return fmt.Errorf("UpdateLayeredWindow 失败：%v", e)
	}
	return nil
}

func (s *layeredSurface) close() {
	procSelectObject.Call(s.dc, s.old)
	procDeleteObject.Call(s.hbm)
	procDeleteDC.Call(s.dc)
}

type layeredWin struct {
	hwnd uintptr
	w, h int
	surf *layeredSurface
}

func newLayeredWin(x, y int32, w, h int) (*layeredWin, error) {
	return createLayeredWin(x, y, w, h, overlayVisibleInCapture)
}

func createLayeredWin(x, y int32, w, h int, share bool) (*layeredWin, error) {
	if err := registerOverlayClass(); err != nil {
		return nil, err
	}
	class, _ := windows.UTF16PtrFromString("DesktopProbeOverlay")
	instance, _, _ := procGetModuleHandleW.Call(0)
	hwnd, _, e := procCreateWindowExW.Call(
		wsExLayered|wsExTransparent|wsExTopmost|wsExToolWindow|wsExNoActivate,
		uintptr(unsafe.Pointer(class)), 0, wsPopup,
		uintptr(x), uintptr(y), uintptr(w), uintptr(h),
		0, 0, instance, 0)
	if hwnd == 0 {
		return nil, fmt.Errorf("CreateWindowExW 失败：%v", e)
	}
	if !share {
		if r, _, _ := procSetWindowDisplayAff.Call(hwnd, wdaExcludeFromCapture); r == 0 {
			// 失败不致命：捕获排除不支持时，截图会把叠加层拍进去。
			fmt.Fprintln(os.Stderr, "[probe] 警告：SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) 失败，截图可能包含叠加层")
		}
	}
	surf, err := newLayeredSurface(w, h)
	if err != nil {
		procDestroyWindow.Call(hwnd)
		return nil, err
	}
	return &layeredWin{hwnd: hwnd, w: w, h: h, surf: surf}, nil
}

func (l *layeredWin) show() { procShowWindow.Call(l.hwnd, swShowNoActivate) }
func (l *layeredWin) hide() { procShowWindow.Call(l.hwnd, 0 /* SW_HIDE */) }

func (l *layeredWin) destroy() {
	procDestroyWindow.Call(l.hwnd)
	l.surf.close()
}

// ===== 绘制基础 =====

func blendPixel(img *image.RGBA, x, y int, c color.RGBA, cov float64) {
	if cov <= 0 || !(image.Point{X: x, Y: y}.In(img.Bounds())) {
		return
	}
	a := float64(c.A) / 255 * math.Min(1, cov)
	d := img.RGBAAt(x, y)
	da := float64(d.A) / 255
	outA := a + da*(1-a)
	if outA <= 0 {
		return
	}
	mix := func(s, dst uint8) uint8 {
		return uint8((float64(s)*a + float64(dst)*da*(1-a)) / outA)
	}
	img.SetRGBA(x, y, color.RGBA{R: mix(c.R, d.R), G: mix(c.G, d.G), B: mix(c.B, d.B), A: uint8(outA * 255)})
}

func fillRect(img *image.RGBA, x0, y0, x1, y1 int, c color.RGBA) {
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			blendPixel(img, x, y, c, 1)
		}
	}
}

func sdRoundedRect(px, py, cx, cy, hw, hh, r float64) float64 {
	qx := math.Abs(px-cx) - hw + r
	qy := math.Abs(py-cy) - hh + r
	return math.Hypot(math.Max(qx, 0), math.Max(qy, 0)) + math.Min(math.Max(qx, qy), 0) - r
}

func strokeRoundedRect(img *image.RGBA, x0, y0, x1, y1 int, radius, thickness float64, c color.RGBA) {
	cx, cy := float64(x0+x1)/2, float64(y0+y1)/2
	hw, hh := float64(x1-x0)/2, float64(y1-y0)/2
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			d := math.Abs(sdRoundedRect(float64(x)+0.5, float64(y)+0.5, cx, cy, hw, hh, radius))
			cov := math.Max(0, 1-(d-thickness/2))
			if cov > 0 {
				blendPixel(img, x, y, c, cov)
			}
		}
	}
}

func fillRoundedRect(img *image.RGBA, x0, y0, x1, y1 int, radius float64, c color.RGBA) {
	cx, cy := float64(x0+x1)/2, float64(y0+y1)/2
	hw, hh := float64(x1-x0)/2, float64(y1-y0)/2
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			d := sdRoundedRect(float64(x)+0.5, float64(y)+0.5, cx, cy, hw, hh, radius)
			cov := math.Max(0, math.Min(1, 0.5-d))
			if cov > 0 {
				blendPixel(img, x, y, c, cov)
			}
		}
	}
}

func fillCircle(img *image.RGBA, cx, cy, r float64, c color.RGBA) {
	for y := int(cy - r - 1); y <= int(cy+r+1); y++ {
		for x := int(cx - r - 1); x <= int(cx+r+1); x++ {
			d := math.Hypot(float64(x)+0.5-cx, float64(y)+0.5-cy)
			cov := math.Max(0, math.Min(1, r-d+0.5))
			blendPixel(img, x, y, c, cov)
		}
	}
}

func strokeCircle(img *image.RGBA, cx, cy, r, thickness float64, c color.RGBA) {
	for y := int(cy - r - thickness - 1); y <= int(cy+r+thickness+1); y++ {
		for x := int(cx - r - thickness - 1); x <= int(cx+r+thickness+1); x++ {
			d := math.Abs(math.Hypot(float64(x)+0.5-cx, float64(y)+0.5-cy) - r)
			cov := math.Max(0, math.Min(1, thickness/2-d+0.5))
			blendPixel(img, x, y, c, cov)
		}
	}
}

func fillPolygon(img *image.RGBA, pts [][2]float64, c color.RGBA) {
	minX, minY := math.MaxFloat64, math.MaxFloat64
	maxX, maxY := 0.0, 0.0
	for _, p := range pts {
		minX, minY = math.Min(minX, p[0]), math.Min(minY, p[1])
		maxX, maxY = math.Max(maxX, p[0]), math.Max(maxY, p[1])
	}
	inside := func(x, y float64) bool {
		in := false
		j := len(pts) - 1
		for i := 0; i < len(pts); i++ {
			xi, yi := pts[i][0], pts[i][1]
			xj, yj := pts[j][0], pts[j][1]
			if (yi > y) != (yj > y) && x < (xj-xi)*(y-yi)/(yj-yi)+xi {
				in = !in
			}
			j = i
		}
		return in
	}
	for y := int(minY); y <= int(maxY); y++ {
		for x := int(minX); x <= int(maxX); x++ {
			if inside(float64(x)+0.5, float64(y)+0.5) {
				blendPixel(img, x, y, c, 1)
			}
		}
	}
}

// drawTextMask 用 GDI 把文字画进一张 32bpp DIB，再按灰度当作 alpha 合成到 img。
// 这样可以复用系统字体（含中文），不需要内嵌字体或第三方库。
func drawTextMask(img *image.RGBA, x, y int, text string, px int, c color.RGBA) {
	if text == "" {
		return
	}
	units := utf16Encode(text)
	w, h := len(units)*px+16, px*2+8
	if w <= 0 || h <= 0 {
		return
	}
	screen, _, _ := procGetDC.Call(0)
	defer procReleaseDC.Call(0, screen)
	dc, _, _ := procCreateCompatibleDC.Call(screen)
	if dc == 0 {
		return
	}
	defer procDeleteDC.Call(dc)
	bi := bitmapInfo{Header: bitmapInfoHeader{
		Size: uint32(unsafe.Sizeof(bitmapInfoHeader{})), Width: int32(w), Height: -int32(h),
		Planes: 1, BitCount: 32, Compression: biRGB,
	}}
	var bits unsafe.Pointer
	hbm, _, _ := procCreateDIBSection.Call(dc, uintptr(unsafe.Pointer(&bi)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if hbm == 0 || bits == nil {
		return
	}
	defer procDeleteObject.Call(hbm)
	old, _, _ := procSelectObject.Call(dc, hbm)
	defer procSelectObject.Call(dc, old)
	buf := unsafe.Slice((*byte)(bits), w*h*4)
	for i := range buf {
		buf[i] = 0
	}
	face, err := windows.UTF16PtrFromString("Microsoft YaHei UI")
	if err != nil {
		return
	}
	font, _, _ := procCreateFontW.Call(uintptr(uint32(int32(-px))), 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 4, 0, uintptr(unsafe.Pointer(face)))
	if font == 0 {
		return
	}
	oldFont, _, _ := procSelectObject.Call(dc, font)
	defer func() {
		procSelectObject.Call(dc, oldFont)
		procDeleteObject.Call(font)
	}()
	procSetBkMode.Call(dc, 1) // TRANSPARENT
	procSetTextColor.Call(dc, 0x00FFFFFF)
	txt, err := windows.UTF16PtrFromString(text)
	if err != nil {
		return
	}
	procTextOutW.Call(dc, 4, uintptr(px/4), uintptr(unsafe.Pointer(txt)), uintptr(len(units)))
	for i := 0; i < w*h; i++ {
		r, g, b := buf[i*4+2], buf[i*4+1], buf[i*4]
		mask := r
		if g > mask {
			mask = g
		}
		if b > mask {
			mask = b
		}
		if mask > 0 {
			blendPixel(img, x+i%w, y+i/w, c, float64(mask)/255)
		}
	}
}

func premultiplyBGRA(dst []byte, src *image.RGBA) {
	p := src.Pix
	for i := 0; i+3 < len(p) && i+3 < len(dst); i += 4 {
		a := uint32(p[i+3])
		dst[i+0] = byte(uint32(p[i+2]) * a / 255)
		dst[i+1] = byte(uint32(p[i+1]) * a / 255)
		dst[i+2] = byte(uint32(p[i+0]) * a / 255)
		dst[i+3] = byte(a)
	}
}

// ===== 演示 =====

var accent = color.RGBA{R: 91, G: 157, B: 255, A: 255}
var accentSoft = color.RGBA{R: 91, G: 157, B: 255, A: 160}
var darkPill = color.RGBA{R: 22, G: 24, B: 30, A: 225}
var white = color.RGBA{R: 245, G: 247, B: 255, A: 255}

const (
	hudWidth  = 340
	hudHeight = 44
)

type borderStripRect struct {
	x, y     int32
	w, h     int
	vertical bool
}

// borderStripsFor 按显示器逐台生成四条边框；显示器之间互不共享边条。
func borderStripsFor(monitors []rect, thick int) []borderStripRect {
	if thick <= 0 {
		thick = 1
	}
	var out []borderStripRect
	for _, m := range monitors {
		w, h := int(m.width()), int(m.height())
		if w <= 2*thick || h <= 2*thick {
			continue
		}
		out = append(out,
			borderStripRect{x: m.Left, y: m.Top, w: w, h: thick},
			borderStripRect{x: m.Left, y: m.Bottom - int32(thick), w: w, h: thick},
			borderStripRect{x: m.Left, y: m.Top + int32(thick), w: thick, h: h - 2*thick, vertical: true},
			borderStripRect{x: m.Right - int32(thick), y: m.Top + int32(thick), w: thick, h: h - 2*thick, vertical: true},
		)
	}
	return out
}

type overlayStrip struct {
	win  *layeredWin
	spec borderStripRect
}

type overlayDemo struct {
	vs          rect
	focus       rect
	monitors    int
	t0          time.Time
	phase       float64
	strips      []overlayStrip
	cursor      *layeredWin
	ripple      *layeredWin
	hud         *layeredWin
	cursorX     float64
	cursorY     float64
	waypoint    int
	segStart    time.Time
	segFrom     [2]float64
	rippleStart time.Time
	rippleAt    [2]float64
}

func runOverlayDemo(seconds float64, hudText string) error {
	vs := virtualScreen()
	if vs.width() < 100 || vs.height() < 100 {
		return fmt.Errorf("虚拟屏幕尺寸异常：%dx%d", vs.width(), vs.height())
	}
	monitors := monitorRects()
	if len(monitors) == 0 {
		return fmt.Errorf("没有枚举到活动显示器")
	}
	focus, ok := primaryMonitorRect()
	if !ok {
		focus = vs
	}
	if seconds <= 0 {
		seconds = 6
	}
	if hudText == "" {
		hudText = "AI CONTROL"
	}
	d := &overlayDemo{vs: vs, focus: focus, monitors: len(monitors), t0: time.Now()}
	const thick = 3

	specs := borderStripsFor(monitors, thick)
	wins := make([]*layeredWin, 0, len(specs)+3)
	destroyAll := func() {
		for _, w := range wins {
			w.destroy()
		}
	}
	for _, spec := range specs {
		win, err := newLayeredWin(spec.x, spec.y, spec.w, spec.h)
		if err != nil {
			destroyAll()
			return err
		}
		wins = append(wins, win)
		d.strips = append(d.strips, overlayStrip{win: win, spec: spec})
	}
	cursor, err := newLayeredWin(focus.Left+focus.width()/4, focus.Top+focus.height()/4, cursorCanvas, cursorCanvas)
	if err != nil {
		destroyAll()
		return err
	}
	wins = append(wins, cursor)
	d.cursor = cursor
	ripple, err := newLayeredWin(focus.Left, focus.Top, 128, 128)
	if err != nil {
		destroyAll()
		return err
	}
	wins = append(wins, ripple)
	d.ripple = ripple
	hud, err := newLayeredWin(focus.Left+(focus.width()-hudWidth)/2, focus.Top+24, hudWidth, hudHeight)
	if err != nil {
		destroyAll()
		return err
	}
	wins = append(wins, hud)
	d.hud = hud

	for _, w := range wins {
		w.show()
	}
	defer destroyAll()

	// 光标路径：主显示器象限中心，1.4s 一段，到达时落一个涟漪。
	d.segFrom = [2]float64{float64(focus.Left) + float64(focus.width())*0.25, float64(focus.Top) + float64(focus.height())*0.3}
	d.cursorX, d.cursorY = d.segFrom[0], d.segFrom[1]
	d.segStart = time.Now()
	waypoints := [][2]float64{
		{float64(focus.Left) + float64(focus.width())*0.72, float64(focus.Top) + float64(focus.height())*0.34},
		{float64(focus.Left) + float64(focus.width())*0.62, float64(focus.Top) + float64(focus.height())*0.72},
		{float64(focus.Left) + float64(focus.width())*0.28, float64(focus.Top) + float64(focus.height())*0.66},
		{float64(focus.Left) + float64(focus.width())*0.25, float64(focus.Top) + float64(focus.height())*0.3},
	}

	ticker := time.NewTicker(time.Second / 30)
	defer ticker.Stop()
	deadline := time.Now().Add(time.Duration(seconds * float64(time.Second)))
	for time.Now().Before(deadline) {
		<-ticker.C
		d.phase += 2 * math.Pi / (2.4 * 30)
		d.tick(waypoints, hudText)
	}
	fmt.Printf("overlay demo: %.1fs，%d 台显示器 / %d 条边框，光标/涟漪/HUD 已展示并自动清理（捕获排除已尝试）\n",
		seconds, d.monitors, len(d.strips))
	return nil
}

func (d *overlayDemo) tick(waypoints [][2]float64, hudText string) {
	// 边框：每台显示器独立四边，呼吸 + 绕周流光。
	breath := 0.55 + 0.25*math.Sin(d.phase)
	shimmer := math.Mod(d.phase/(2*math.Pi)*2.4/6.0, 1.0)
	for _, st := range d.strips {
		w := st.win
		img := image.NewRGBA(image.Rect(0, 0, w.w, w.h))
		vertical := st.spec.vertical
		long := w.w
		if vertical {
			long = w.h
		}
		for u := 0; u < long; u++ {
			frac := float64(u) / float64(long)
			dist := math.Abs(frac - shimmer)
			if dist > 0.5 {
				dist = 1 - dist
			}
			boost := 0.0
			if dist < 0.06 {
				boost = (0.06 - dist) / 0.06 * 0.9
			}
			a := math.Min(1, breath+boost)
			c := color.RGBA{R: accent.R, G: accent.G, B: accent.B, A: uint8(255 * a)}
			if vertical {
				for x := 0; x < w.w; x++ {
					img.SetRGBA(x, u, c)
				}
			} else {
				for y := 0; y < w.h; y++ {
					img.SetRGBA(u, y, c)
				}
			}
		}
		_ = w.surf.update(w.hwnd, st.spec.x, st.spec.y, img)
	}

	// 虚拟光标：分段滑行，到达后落涟漪。
	segDur := 1400 * time.Millisecond
	elapsed := time.Since(d.segStart)
	if elapsed >= segDur {
		d.segStart = time.Now()
		d.segFrom = [2]float64{d.cursorX, d.cursorY}
		d.rippleAt = d.segFrom
		d.rippleStart = time.Now()
		d.waypoint = (d.waypoint + 1) % len(waypoints)
		elapsed = 0
	}
	target := waypoints[d.waypoint]
	t := float64(elapsed) / float64(segDur)
	if t > 1 {
		t = 1
	}
	ease := t * t * (3 - 2*t)
	d.cursorX = d.segFrom[0] + (target[0]-d.segFrom[0])*ease
	d.cursorY = d.segFrom[1] + (target[1]-d.segFrom[1])*ease
	d.renderCursor()

	// 涟漪
	if !d.rippleStart.IsZero() {
		rt := float64(time.Since(d.rippleStart)) / float64(900*time.Millisecond)
		if rt <= 1.2 {
			img := image.NewRGBA(image.Rect(0, 0, 128, 128))
			radius := 64 * rt
			alpha := uint8(180 * math.Max(0, 1-rt))
			strokeCircle(img, 64, 64, radius, 3, color.RGBA{R: accent.R, G: accent.G, B: accent.B, A: alpha})
			if rt < 0.2 {
				fillCircle(img, 64, 64, 6, color.RGBA{R: accent.R, G: accent.G, B: accent.B, A: alpha})
			}
			_ = d.ripple.surf.update(d.ripple.hwnd, int32(d.rippleAt[0])-64, int32(d.rippleAt[1])-64, img)
		}
	}

	// HUD
	hud := hudImage(d.hud.w, d.hud.h, hudText, d.phase)
	_ = d.hud.surf.update(d.hud.hwnd, d.hudX(), d.hudY(), hud)
}

// hudImage 画控制提示胶囊（Win11 深色胶囊：呼吸圆点 + 文案垂直居中）。
func hudImage(w, h int, text string, phase float64) *image.RGBA {
	hud := hudBackground(w, h, text)
	drawHUDDot(hud, phase)
	return hud
}

func drawHUDDot(hud *image.RGBA, phase float64) {
	dotAlpha := uint8(180 + 75*(0.5+0.5*math.Sin(phase*2)))
	fillCircle(hud, 20, float64(hud.Bounds().Dy())/2, 4, color.RGBA{R: 96, G: 205, B: 255, A: dotAlpha})
}

func hudBackground(w, h int, text string) *image.RGBA {
	hud := image.NewRGBA(image.Rect(0, 0, w, h))
	radius := float64(h) / 2
	fillRoundedRect(hud, 0, 0, w, h, radius, color.RGBA{R: 43, G: 43, B: 43, A: 242})
	strokeRoundedRect(hud, 1, 1, w-1, h-1, radius-0.5, 1, color.RGBA{R: 255, G: 255, B: 255, A: 30})
	const fontPx = 13
	textY := 0
	if _, textH := measureText(text, fontPx); textH > 0 {
		// drawTextMask 在 y+px/4 处开始画，所以先减掉这段内边距再做垂直居中。
		textY = (h-textH)/2 - fontPx/4
	}
	drawTextMask(hud, 32, textY, text, fontPx, color.RGBA{R: 243, G: 243, B: 243, A: 255})
	return hud
}

// measureText 返回文字在 GDI 字体下的像素宽高（供 HUD 垂直居中）。
func measureText(text string, px int) (int, int) {
	units := utf16Encode(text)
	if len(units) == 0 {
		return 0, 0
	}
	screen, _, _ := procGetDC.Call(0)
	defer procReleaseDC.Call(0, screen)
	dc, _, _ := procCreateCompatibleDC.Call(screen)
	if dc == 0 {
		return 0, 0
	}
	defer procDeleteDC.Call(dc)
	face, err := windows.UTF16PtrFromString("Microsoft YaHei UI")
	if err != nil {
		return 0, 0
	}
	font, _, _ := procCreateFontW.Call(uintptr(uint32(int32(-px))), 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 4, 0, uintptr(unsafe.Pointer(face)))
	if font == 0 {
		return 0, 0
	}
	old, _, _ := procSelectObject.Call(dc, font)
	defer func() {
		procSelectObject.Call(dc, old)
		procDeleteObject.Call(font)
	}()
	var sz size
	procGetTextExtentPoint32W.Call(dc, uintptr(unsafe.Pointer(&units[0])), uintptr(len(units)), uintptr(unsafe.Pointer(&sz)))
	return int(sz.Cx), int(sz.Cy)
}

// stripBreathImage 是常驻控制层的纯色呼吸边框（比 demo 的流光更安静）。
func stripBreathImage(w, h int, alpha float64) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	a := uint8(255 * math.Max(0, math.Min(1, alpha)))
	fillRect(img, 0, 0, w, h, color.RGBA{R: accent.R, G: accent.G, B: accent.B, A: a})
	return img
}

func (d *overlayDemo) hudX() int32 {
	return d.focus.Left + (d.focus.width()-int32(d.hud.w))/2
}
func (d *overlayDemo) hudY() int32 { return d.focus.Top + 24 }

func (d *overlayDemo) renderCursor() {
	_ = d.cursor.surf.update(d.cursor.hwnd, int32(d.cursorX)-cursorTipX, int32(d.cursorY)-cursorTipY, cursorImage())
}
