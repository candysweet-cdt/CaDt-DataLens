//go:build windows

package engine

// control_overlay.go：控制会话的常驻反馈层。
// 每台显示器一组呼吸边框；虚拟鼠标跟随真实指针；点击时落涟漪；主屏顶部显示 HUD。
// 截图前由 suspendControlOverlay 暂停（WDA 捕获排除之外的兜底）。

import (
	"flag"
	"fmt"
	"image"
	"image/color"
	"math"
	"os"
	"os/signal"
	"runtime"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"
)

const (
	controlRippleSeconds = 0.45
	controlCursorSize    = cursorCanvas
	controlRippleSize    = 128
	controlBorderThick   = 4
)

var activeControlOverlay atomic.Pointer[controlOverlay]

// StartDesktopOverlay 供应用主进程使用。回调只作用于本次会话，旧进程的迟到消息
// 不能控制下一次创建的反馈层。急停键仍由执行输入的 Worker 注册。
func StartDesktopOverlay() (func(), func(string, int32, int32), error) {
	// 远程桌面和整屏共享需要看见反馈。执行器自己的截图仍走 suspend/resume。
	// 宿主对整个控制会话持有 Ctrl+Alt+F10 急停监听（worker 只在写操作期间兜底注册）。
	o, err := startOverlayMode("AI 正在控制电脑 · Ctrl+Alt+F10 紧急停止", true)
	if err != nil {
		return nil, nil, err
	}
	return o.stopOverlay, func(event string, x, y int32) {
		switch event {
		case "click":
			o.click(x, y)
		case "suspend":
			o.suspend()
		case "resume":
			o.resume()
		}
	}, nil
}

type overlayCommand struct {
	suspend bool
	ack     chan struct{}
}

type controlOverlay struct {
	stop     chan struct{}
	done     chan struct{}
	cmd      chan overlayCommand
	clicks   chan screenPoint
	text     string
	stopOnce sync.Once
	share    bool
}

func startControlOverlay(text string) (*controlOverlay, error) {
	return startOverlayMode(text, overlayVisibleInCapture)
}

func startOverlayMode(text string, share bool) (*controlOverlay, error) {
	if activeControlOverlay.Load() != nil {
		return nil, fmt.Errorf("控制反馈层已在运行")
	}
	if text == "" {
		text = "AI 正在控制你的电脑"
	}
	o := &controlOverlay{
		stop:   make(chan struct{}),
		done:   make(chan struct{}),
		cmd:    make(chan overlayCommand, 4),
		clicks: make(chan screenPoint, 16),
		text:   text,
		share:  share,
	}
	ready := make(chan error, 1)
	go o.run(ready)
	if err := <-ready; err != nil {
		return nil, err
	}
	activeControlOverlay.Store(o)
	controlClickHook.Store(o.click)
	return o, nil
}

func (o *controlOverlay) click(x, y int32) {
	select {
	case o.clicks <- screenPoint{x: x, y: y}:
	default:
	}
}

func (o *controlOverlay) stopOverlay() {
	o.stopOnce.Do(func() { close(o.stop) })
	<-o.done
	if activeControlOverlay.Load() == o {
		activeControlOverlay.Store(nil)
		controlClickHook.Store(func(int32, int32) {})
	}
}

func (o *controlOverlay) suspend() { o.sendCommand(true) }
func (o *controlOverlay) resume()  { o.sendCommand(false) }

func (o *controlOverlay) sendCommand(suspend bool) {
	ack := make(chan struct{})
	select {
	case o.cmd <- overlayCommand{suspend: suspend, ack: ack}:
	case <-o.done:
		return
	case <-time.After(2 * time.Second):
		return
	}
	select {
	case <-ack:
	case <-o.done:
	case <-time.After(2 * time.Second):
	}
}

// suspendControlOverlay 在截图前隐藏反馈层，返回的函数恢复显示。
// show-in-capture 调试模式不暂停，便于截图检查反馈层。
func suspendControlOverlay() func() {
	if bridge := hostOverlay.Load(); bridge != nil {
		return bridge.suspend()
	}
	if overlayVisibleInCapture {
		return func() {}
	}
	ov := activeControlOverlay.Load()
	if ov == nil {
		return func() {}
	}
	ov.suspend()
	return ov.resume
}

func (o *controlOverlay) run(ready chan<- error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(o.done)

	monitors := monitorRects()
	if len(monitors) == 0 {
		ready <- fmt.Errorf("没有枚举到活动显示器")
		return
	}
	focus, ok := primaryMonitorRect()
	if !ok {
		focus = virtualScreen()
	}

	specs := borderStripsFor(monitors, controlBorderThick)
	wins := make([]*layeredWin, 0, len(specs)+3)
	var strips []overlayStrip
	var cursorWin, rippleWin, hudWin *layeredWin
	cleanup := func() {
		for _, w := range wins {
			w.destroy()
		}
	}

	for _, spec := range specs {
		win, err := createLayeredWin(spec.x, spec.y, spec.w, spec.h, o.share)
		if err != nil {
			cleanup()
			ready <- err
			return
		}
		wins = append(wins, win)
		strips = append(strips, overlayStrip{win: win, spec: spec})
	}
	var err error
	cursorWin, err = createLayeredWin(0, 0, controlCursorSize, controlCursorSize, o.share)
	if err != nil {
		cleanup()
		ready <- err
		return
	}
	wins = append(wins, cursorWin)
	rippleWin, err = createLayeredWin(0, 0, controlRippleSize, controlRippleSize, o.share)
	if err != nil {
		cleanup()
		ready <- err
		return
	}
	wins = append(wins, rippleWin)
	hudX := focus.Left + (focus.width()-hudWidth)/2
	hudY := focus.Top + 24
	hudWin, err = createLayeredWin(hudX, hudY, hudWidth, hudHeight, o.share)
	if err != nil {
		cleanup()
		ready <- err
		return
	}
	wins = append(wins, hudWin)
	defer cleanup()

	cursorImg := cursorImage()
	px, py := cursorPos()
	// 首帧在进入控制模式返回前提交，绘制失败则拒绝启动，不留下不可见的控制会话。
	if err = cursorWin.surf.update(cursorWin.hwnd, px-cursorTipX, py-cursorTipY, cursorImg); err != nil {
		ready <- err
		return
	}
	for _, st := range strips {
		premultiplyBGRA(st.win.surf.bits, stripBreathImage(st.win.w, st.win.h, 1))
		if err = st.win.surf.present(st.win.hwnd, st.spec.x, st.spec.y, 204); err != nil {
			ready <- err
			return
		}
	}
	hudBase := hudBackground(hudWidth, hudHeight, o.text)
	hud := image.NewRGBA(hudBase.Bounds())
	copy(hud.Pix, hudBase.Pix)
	drawHUDDot(hud, 0)
	if err = hudWin.surf.update(hudWin.hwnd, hudX, hudY, hud); err != nil {
		ready <- err
		return
	}
	for _, w := range wins {
		w.show()
	}
	rippleWin.hide()

	var (
		suspended   bool
		rippleOn    bool
		rippleShown bool
		rippleAt    screenPoint
		rippleStart time.Time
		breathStart = time.Now()
	)

	ready <- nil
	dispatch := user32.NewProc("DispatchMessageW")
	ticker := time.NewTicker(time.Second / 30)
	defer ticker.Stop()
	for {
		select {
		case <-o.stop:
			return
		case cmd := <-o.cmd:
			if cmd.suspend && !suspended {
				for _, w := range wins {
					w.hide()
				}
				suspended = true
			} else if !cmd.suspend && suspended {
				for _, st := range strips {
					st.win.show()
				}
				cursorWin.show()
				hudWin.show()
				if rippleOn {
					rippleWin.show()
					rippleShown = true
				}
				suspended = false
				breathStart = time.Now()
			}
			close(cmd.ack)
		case p := <-o.clicks:
			rippleAt, rippleStart, rippleOn = p, time.Now(), true
		case now := <-ticker.C:
			var msg eventMessage
			for i := 0; i < 32; i++ {
				if ok, _, _ := peekEventMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1); ok == 0 {
					break
				}
				dispatch.Call(uintptr(unsafe.Pointer(&msg)))
			}
			if suspended {
				continue
			}
			elapsed := now.Sub(breathStart).Seconds()
			breath := 0.5 + 0.3*(0.5+0.5*math.Cos(2*math.Pi*elapsed/3))
			for _, st := range strips {
				_ = st.win.surf.present(st.win.hwnd, st.spec.x, st.spec.y, byte(255*breath))
			}

			if x, y := cursorPos(); x != px || y != py {
				px, py = x, y
				_ = cursorWin.surf.present(cursorWin.hwnd, px-cursorTipX, py-cursorTipY, 255)
			}

			if rippleOn {
				t := now.Sub(rippleStart).Seconds() / controlRippleSeconds
				if t >= 1 {
					rippleOn = false
					if rippleShown {
						rippleWin.hide()
						rippleShown = false
					}
				} else {
					img := image.NewRGBA(image.Rect(0, 0, controlRippleSize, controlRippleSize))
					radius := 6 + t*58
					alpha := uint8(210 * (1 - t))
					ring := color.RGBA{R: accent.R, G: accent.G, B: accent.B, A: alpha}
					strokeCircle(img, controlRippleSize/2, controlRippleSize/2, radius, 3, ring)
					if t < 0.3 {
						fillCircle(img, controlRippleSize/2, controlRippleSize/2, 5, ring)
					}
					_ = rippleWin.surf.update(rippleWin.hwnd, rippleAt.x-controlRippleSize/2, rippleAt.y-controlRippleSize/2, img)
					if !rippleShown {
						rippleWin.show()
						rippleShown = true
					}
				}
			}

			phase := elapsed * 2 * math.Pi / 1.2
			copy(hud.Pix, hudBase.Pix)
			drawHUDDot(hud, phase)
			_ = hudWin.surf.update(hudWin.hwnd, hudX, hudY, hud)
		}
	}
}

// runMCPCommand：mcp 子命令（可选常驻反馈层）。
func runMCPCommand(argv []string) error {
	fs := flag.NewFlagSet("mcp", flag.ExitOnError)
	overlayOn := fs.Bool("overlay", false, "显示控制反馈层（边框/虚拟光标/涟漪/HUD）")
	text := fs.String("overlay-text", "AI 正在控制你的电脑", "HUD 文案")
	showInCapture := fs.Bool("show-in-capture", false, "调试：让截图包含反馈层")
	_ = fs.Parse(argv)
	if *showInCapture {
		overlayVisibleInCapture = true
	}
	if *overlayOn {
		ov, err := startControlOverlay(*text)
		if err != nil {
			return fmt.Errorf("启动控制反馈层失败：%w", err)
		}
		defer ov.stopOverlay()
	}
	return runMCP()
}

func runOverlayControl(seconds float64, text string, showInCapture bool) error {
	if showInCapture {
		overlayVisibleInCapture = true
	}
	ov, err := startControlOverlay(text)
	if err != nil {
		return err
	}
	defer ov.stopOverlay()
	if seconds <= 0 {
		fmt.Fprintln(os.Stderr, "control overlay running; Ctrl+C to stop")
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, os.Interrupt)
		<-sig
		fmt.Fprintln(os.Stderr, "stopping control overlay")
		return nil
	}
	fmt.Fprintf(os.Stderr, "control overlay running for %.1fs ...\n", seconds)
	time.Sleep(time.Duration(seconds * float64(time.Second)))
	return nil
}
