package main

// window_geometry.go：窗口位置/尺寸记忆（浮窗行为工程化的第一块）。
//
// 窗口角色（main / float / debug）各记一份还原矩形：移动/缩放经 500ms 防抖落盘，
// 关窗与退出时同步 flush。创建窗口时按当前显示器布局收敛，拔掉显示器或改分辨率后
// 不会落在屏幕外；额外主窗口（main-2/…）不单独持久化，从 main 的还原矩形级联，
// 避免叠在同一位置。
//
// 角色而不是窗口名做 key：窗口名随打开顺序变化（main-2 这次是第二个窗口，下次
// 可能是另一个工作区），按名字存会让位置在重启后错位。

import (
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"datalens/internal/windowgeom"
	"datalens/internal/windowreg"
)

type windowGeometryManager struct {
	reg   *windowreg.Registry[*application.WebviewWindow]
	state *windowgeom.Persistence
}

func newWindowGeometryManager(reg *windowreg.Registry[*application.WebviewWindow]) *windowGeometryManager {
	return &windowGeometryManager{
		reg:   reg,
		state: windowgeom.NewPersistence(func() string { return appDataChild("window-state.json") }, reportGeometryError),
	}
}

func reportGeometryError(err error) {
	writeAppLog("warn", "窗口几何落盘失败：%v", err)
}

// screenWorkAreas 返回当前显示器工作区（物理像素）与主屏工作区。
func screenWorkAreas() (areas []windowgeom.Rect, primary windowgeom.Rect) {
	if wailsApp == nil || wailsApp.Screen == nil {
		return nil, windowgeom.Rect{}
	}
	for _, s := range wailsApp.Screen.GetAll() {
		if s == nil {
			continue
		}
		areas = append(areas, screenWorkArea(s))
	}
	if p := wailsApp.Screen.GetPrimary(); p != nil {
		primary = screenWorkArea(p)
	}
	if !primary.Valid() && len(areas) > 0 {
		primary = areas[0]
	}
	return areas, primary
}

func screenWorkArea(s *application.Screen) windowgeom.Rect {
	if s == nil {
		return windowgeom.Rect{}
	}
	// v3 的窗口 Position/Size 是 DIP 逻辑坐标（Windows 实现里 PhysicalToDipRect），
	// 工作区必须同空间取 WorkArea；PhysicalWorkArea 是物理像素，混用会在
	// 非 100% 缩放 / 混合 DPI 下把窗口夹到屏幕外（审查 P1-1）。
	wa := s.WorkArea
	return windowgeom.Rect{X: wa.X, Y: wa.Y, Width: wa.Width, Height: wa.Height}
}

// geometryRestoreKey / geometryPersistKey 只是转调：key 规则在
// internal/windowgeom/keys.go（纯函数，测试随包）。保留薄包装是为了让窗口族
// 的调用点不必在 Mode 与字符串之间来回转换。
func geometryRestoreKey(spec windowSpec, modeCount int) (string, int) {
	return windowgeom.RestoreKey(string(spec.Mode), spec.Name, modeCount)
}

func geometryPersistKey(spec windowSpec, isPrimary bool) string {
	return windowgeom.PersistKey(string(spec.Mode), spec.Name, isPrimary)
}

// initialGeometry 计算窗口创建时应使用的矩形。ok=false 时保持 v3 默认居中。
func (g *windowGeometryManager) initialGeometry(reg *windowreg.Registry[*application.WebviewWindow], spec windowSpec, defaultW, defaultH, minW, minH int) (windowgeom.Rect, bool) {
	key, cascade := geometryRestoreKey(spec, reg.CountMode(spec.Mode))
	if key == "" {
		return windowgeom.Rect{}, false
	}
	areas, primary := screenWorkAreas()
	saved, ok := g.state.Get(key)
	return windowgeom.ComputeInitial(windowgeom.InitialInput{
		Saved: saved, HasSaved: ok, Cascade: cascade,
		DefaultW: defaultW, DefaultH: defaultH, MinW: minW, MinH: minH,
		Areas: areas, Primary: primary,
	})
}

// capture 把当前窗口几何写进内存并安排落盘；最小化/全屏/最大化时保留还原矩形。
//
// maximisedHint 来自权威的状态事件（WindowMaximise / WindowUnMaximise / WindowRestore），
// 非 nil 时直接采用，不再用延迟回调时的 w.IsMaximised() 反推：Wails 的 WindowDidMove
// 经 50ms 防抖才发，回调时刻的最大化态可能已经和事件时刻相反（见 installGeometryHooks）。
func (g *windowGeometryManager) capture(st *windowState, maximisedHint *bool, source string) {
	if st == nil {
		return
	}
	spec := st.Startup()
	key := geometryPersistKey(spec, g.reg.Primary() == st)
	if key == "" {
		return
	}
	w := st.Window()
	if w == nil || w.IsMinimised() || w.IsFullscreen() {
		return
	}
	// 浮窗「收起」时窗口被 UI 压到标题栏高度；这不是用户偏好，跳过采集，
	// 保留收起前的还原矩形（下次打开仍是展开后的大小）。
	if st.IsCollapsed() {
		return
	}
	// 创建阶段的初始定位/尺寸事件会早于 windowReady 到达。此时窗口还不可见，
	// 采集会把「最大化」标记冲成普通状态（重启后就不还原最大化了），直接跳过；
	// 用户真正拖动/缩放时窗口必然可见。
	if !w.IsVisible() {
		return
	}

	maximised := w.IsMaximised()
	if maximisedHint != nil {
		maximised = *maximisedHint
	}
	var r windowgeom.Rect
	if maximised {
		// 最大化时的 Position/Size 是屏幕尺寸，不能当还原矩形；只置标记。
		prev, ok := g.state.Get(key)
		if !ok || !prev.Valid() {
			// 首次运行没移动过就最大化：按默认尺寸在主屏居中合成一条还原记录，
			// 否则「未移动直接最大化」的偏好永远记不下来（审查 P2-3）。
			_, primary := screenWorkAreas()
			if !primary.Valid() {
				return
			}
			policy := windowreg.PolicyFor(spec.Mode)
			r = windowgeom.Center(policy.Width, policy.Height, primary)
		} else {
			r = prev
		}
		r.Maximised = true
	} else {
		x, y := w.Position()
		width, height := w.Size()
		if width <= 0 || height <= 0 {
			return
		}
		r = windowgeom.Rect{X: x, Y: y, Width: width, Height: height}
	}
	prev, hadPrev := g.state.Get(key)
	if !hadPrev || prev.Maximised != r.Maximised {
		writeAppLog("info", "窗口几何状态：%s maximised %v→%v（来源=%s，%d,%d %dx%d）",
			key, hadPrev && prev.Maximised, r.Maximised, source, r.X, r.Y, r.Width, r.Height)
	}
	g.state.Put(key, r)
}

func (g *windowGeometryManager) flush() {
	if err := g.state.Flush(); err != nil {
		reportGeometryError(err)
	}
}

// geometryStateGrace 是权威状态事件之后的静默期：Wails 的 WindowDidMove 把
// WM_MOVE 防抖 50ms 后才发出，回调可能跨过一次最大化/还原切换。静默期内忽略
// 滞后的 move/resize 采集，避免把过时的 maximised 标记写进 window-state.json。
const geometryStateGrace = 150 * time.Millisecond

type geometryHookGuard struct {
	mu             sync.Mutex
	lastStateEvent time.Time
}

func (h *geometryHookGuard) markStateEvent() {
	h.markStateEventAt(time.Now())
}

func (h *geometryHookGuard) markStateEventAt(now time.Time) {
	h.mu.Lock()
	h.lastStateEvent = now
	h.mu.Unlock()
}

func (h *geometryHookGuard) inStateGrace(now time.Time) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return !h.lastStateEvent.IsZero() && now.Sub(h.lastStateEvent) < geometryStateGrace
}

// installGeometryHooks 给窗口挂几何采集钩子。v3 在 Windows 上发的是
// events.Windows.*（WindowDidMove 自带 50ms 防抖）：
//   - 最大化/还原状态只认状态事件（WindowMaximise / WindowUnMaximise / WindowRestore）
//     在事件当下给出的权威值，不让防抖后的 move/resize 反推；
//   - 原生还原（Win+↓ / 拖离顶边 / 贴靠还原）走 WM_SIZE(SIZE_RESTORED) →
//     WindowRestore，不经过 WindowUnMaximise，漏挂会让 maximised=true 粘住，
//     下次启动就按最大化还原、无边框自绘标题栏贴死屏幕上沿。
func installGeometryHooks(reg *windowreg.Registry[*application.WebviewWindow], g *windowGeometryManager, win *application.WebviewWindow, st *windowState) {
	if win == nil || st == nil {
		return
	}
	guard := &geometryHookGuard{}
	stateHook := func(source string, maximised bool) func(*application.WindowEvent) {
		return func(_ *application.WindowEvent) {
			guard.markStateEvent()
			g.capture(st, &maximised, source)
		}
	}
	geometryHook := func(source string) func(*application.WindowEvent) {
		return func(_ *application.WindowEvent) {
			if guard.inStateGrace(time.Now()) {
				return
			}
			g.capture(st, nil, source)
		}
	}
	win.RegisterHook(events.Windows.WindowDidMove, geometryHook("move"))
	win.RegisterHook(events.Windows.WindowDidResize, geometryHook("resize"))
	win.RegisterHook(events.Windows.WindowMaximise, stateHook("maximise", true))
	win.RegisterHook(events.Windows.WindowUnMaximise, stateHook("unmaximise", false))
	win.RegisterHook(events.Windows.WindowRestore, stateHook("restore", false))
}

// ---- 显示器布局看护（拔屏 / 改分辨率的运行期收敛） ----

const (
	// screenWatchInterval：布局轮询周期。v3 在 WM_DISPLAYCHANGE 时自己刷新 ScreenManager
	// 缓存，这里只负责发现「布局变了」这件事——轮询比挂 Win32 钩子省事且足够。
	screenWatchInterval = 10 * time.Second
	// screenWatchSettle：布局变化后等系统排完窗口再收敛（Windows 会自动搬窗口）。
	screenWatchSettle = 1500 * time.Millisecond
)

// startScreenWatch 启动显示器布局看护：布局变化后把可见窗口按新布局收敛一次
// （只平移不缩放，见 windowgeom.ClampVisible）。不还原最大化/全屏/收起态的窗口。
func (a *App) startScreenWatch() {
	go func() {
		last := ""
		for {
			time.Sleep(screenWatchInterval)
			if wailsApp == nil || wailsApp.Screen == nil {
				continue
			}
			areas, _ := screenWorkAreas()
			sig := windowgeom.ScreenAreasSignature(areas)
			if sig == last {
				continue
			}
			first := last == ""
			last = sig
			if first {
				continue // 首轮只记基线
			}
			time.Sleep(screenWatchSettle)
			a.reclampVisibleWindows()
		}
	}()
}

// reclampVisibleWindows 把可见窗口按当前显示器布局收敛（启动收敛的运行期补充）。
func (a *App) reclampVisibleWindows() {
	areas, primary := screenWorkAreas()
	if len(areas) == 0 {
		return
	}
	for _, st := range a.winReg.List() {
		w := st.Window()
		if w == nil || !w.IsVisible() || w.IsMinimised() || w.IsMaximised() || w.IsFullscreen() {
			continue
		}
		if st.IsCollapsed() {
			continue
		}
		// 截图遮罩按物理像素贴屏（SetPhysicalBounds），不走 DIP 收敛；每轮截图都会重新贴。
		if isDesktopOverlay(st) {
			continue
		}
		x, y := w.Position()
		width, height := w.Size()
		cur := windowgeom.Rect{X: x, Y: y, Width: width, Height: height}
		fixed := windowgeom.ClampVisible(cur, areas, primary)
		if !fixed.Valid() || fixed == cur {
			continue
		}
		w.SetPosition(fixed.X, fixed.Y)
		w.SetSize(fixed.Width, fixed.Height)
		writeAppLog("info", "显示器布局变化：窗口 %s 收敛到 (%d,%d) %dx%d", st.Name(), fixed.X, fixed.Y, fixed.Width, fixed.Height)
	}
}
