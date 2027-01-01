// Package screencap 面向用户的屏幕截图引擎：全局热键 → 冻结屏幕 → 选区标注 → 复制 / 保存。
//
// 纯引擎：不 import main、不碰 Wails；宿主能力（投事件、写剪贴板、保存对话框、读配置）
// 一律经 New(Deps) 注入，Win32 调用只住在 capture_windows.go。会话编排（显示器 ↔ 遮罩窗
// 对账、帧的投递与上屏握手、保活窗口的花名册）是本包的纯状态机，根壳只做窗口动作。
package screencap

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
)

const (
	// DefaultHotkey 默认全局热键（X 取「剪取」；Ctrl+Alt+A 已是 AI 浮窗、Ctrl+Alt+S 是 JetBrains 的设置键）。
	DefaultHotkey = "Ctrl+Alt+X"
	// FramePrefix 是帧路由前缀：/<FramePrefix>/<token>.png。
	FramePrefix = "/__capture/"

	// 遮罩页回报的进度阶段。painted / failed 可带 ":<sessionId>" 后缀标明是哪一轮，
	// 带后缀时只认与当前会话匹配的那一条（上一轮的迟到回报不会误标或误杀新一轮）。
	StageBooted  = "booted"  // 页面已启动、开始监听事件
	StagePainted = "painted" // 本轮冻结帧已解码并画到页面上
	StageFailed  = "failed"  // 本轮冻结帧加载 / 解码最终失败（页面重试后仍不行）

	// maxPixels 单帧像素面积上限（与 internal/screenshot 同口径）：显示器热插拔、DPI 切换
	// 瞬间可能报出离谱尺寸，照单分配就是 runtime fatal error。
	maxPixels = 8192 * 8192
	// DefaultIdle 到期释放抓屏缓冲。热键已注册时保留空白遮罩页，否则连窗口一起释放。
	DefaultIdle = 5 * time.Minute
	// finishGrace 是 Finish 成功后等页面来收起的宽限：页面会先让提示停留片刻，但这期间它崩溃 /
	// 重载就来不了了，到点由引擎兜底收起。
	finishGrace = 10 * time.Second
)

// PaintStage / FailStage 拼带会话 id 的进度串（前端 paintedStage / failedStage 与此一致）；裸 StagePainted 仍兼容。
func PaintStage(sessionID string) string { return StagePainted + ":" + sessionID }
func FailStage(sessionID string) string  { return StageFailed + ":" + sessionID }

// splitStage 拆「stage:sid」，返回基础阶段与可选会话 id。
func splitStage(raw string) (base, sid string) {
	base, sid, _ = strings.Cut(raw, ":")
	return base, sid
}

var (
	// ErrUnsupported 当前平台不支持屏幕截图。
	ErrUnsupported = errors.New("屏幕截图仅支持 Windows")
	// ErrBusy 上一轮截图尚未收起。
	ErrBusy = errors.New("上一轮截图尚未结束")
	// ErrNoSession 当前没有进行中的截图。
	ErrNoSession = errors.New("当前没有进行中的截图")
)

// Rect 是虚拟桌面坐标下的矩形（物理像素）。副屏在主屏左侧 / 上方时原点为负。
type Rect struct {
	X, Y, Width, Height int
}

// Frame 是一块屏幕的冻结帧：自下而上存放的 32 位 BGRA（DIB 的原生行序），Stride = Width*4。
// 抓帧后立即在本屏的并行 goroutine 里编码成 PNG（encodeFramePNG），路由只发 PNG 字节。
type Frame struct {
	Pix           []byte
	Width, Height int
}

// Platform 是操作系统能力。capture_windows.go 提供真实实现，其它平台一律返回 ErrUnsupported。
type Platform interface {
	// Monitors 枚举活动显示器（虚拟桌面物理像素坐标）。
	Monitors() ([]Monitor, error)
	// Grab 抓取一块显示器当前的画面。buf 容量合适时原地复用（帧缓冲不在热路径上反复分配）。
	Grab(m Monitor, buf []byte) (Frame, error)
	// CursorPosition 给出鼠标所在的虚拟桌面坐标点。
	CursorPosition() (int, int, error)
	// RegionAt 给出点所在的「别的程序的」顶层窗口矩形。遮罩自己置顶在最上层，所以实现按
	// Z 序枚举；isOverlay 把本进程窗口细分成「截图遮罩（跳过）」与「本应用的普通窗口（识别）」。
	RegionAt(x, y int, isOverlay func(hwnd uintptr) bool) (Rect, bool)
	// DefaultSaveDir 给出建议的快速保存目录（空串 = 没有）。
	DefaultSaveDir() string
}

// CursorGrabber 是 Platform 的可选能力：抓帧时把鼠标指针也画进画面。设置了「指针入图」而平台实现了它，
// 引擎才走这条；没实现的平台开了设置也照常抓帧，只是没有指针。
type CursorGrabber interface {
	GrabWithCursor(m Monitor, buf []byte) (Frame, error)
}

// grab 抓一帧：开了「指针入图」且平台支持时连鼠标指针一起画进去（做教程、演示悬停提示用）。
func (e *Engine) grab(m Monitor, buf []byte, includeCursor bool) (Frame, error) {
	if includeCursor {
		if cg, ok := e.platform.(CursorGrabber); ok {
			return cg.GrabWithCursor(m, buf)
		}
	}
	return e.platform.Grab(m, buf)
}

// Deps 是宿主注入的依赖，全部是函数直传；缺必需项在 New 里 panic（Go 的零值能编译通过，
// 漏注入只会在运行期静默失效）。
type Deps struct {
	Logf func(level, format string, args ...any)
	// Platform 为 nil 表示当前平台不支持（绑定返回「仅支持 Windows」，热键不注册）。
	Platform Platform
	// CallerName 从绑定 ctx 取调用方窗口名（根壳的 callerWindowName）。
	CallerName func(ctx context.Context) string
	// EmitFrame 把帧元数据投给指定的遮罩窗。
	EmitFrame func(windowName string, info CaptureFrameInfo)
	// EmitOwner 在选区持有权变化时广播给全部遮罩窗（capture-owner 事件）。
	EmitOwner func(info CaptureOwnerInfo)
	// LoadSettings 读当前截图设置（config.json 的 capture 段）。
	LoadSettings func() Settings
	// SaveSettings 落盘设置页改的那几项（可选，见 settings.go 的 SaveOptions）：没注入时保存绑定报不支持。
	SaveSettings func(opts SaveOptions) error
	// SaveLastSelection 记住一块刚截走的选区（可选）：页面导出成功后上报，开了「记住上次选区」时
	// 下一轮在同一块屏上把它框出来。没注入 = 不记。
	SaveLastSelection func(sel CaptureSelection) error
	// HotkeyRegistered 报告截图热键当前是否注册成功（设置页回显用）。
	HotkeyRegistered func() bool
	// ClipboardWriteImage 把 PNG 写进系统剪贴板（internal/clipboard.SetImage）。
	ClipboardWriteImage func(pngData []byte) error
	// SaveDialog 弹出以调用方遮罩窗为父的保存对话框；返回空串表示用户取消。
	SaveDialog func(ctx context.Context, defaultName string) (path string, err error)
	// SessionEnded 在一轮截图收起（Dismiss 或遮罩被关）时调用：根壳据此隐藏全部遮罩窗并起空闲计时。
	SessionEnded func()
	// OverlaysReady 在一轮截图里全部遮罩窗都把冻结帧画好时调用一次：根壳据此统一显示。
	OverlaysReady func()
	// FrameFailed 在页面回报本轮帧加载 / 解码失败、引擎已清会话并调过 SessionEnded 后调用
	// （可选，nil 安全）：根壳据此写日志并发系统通知，而不是让用户干等看护超时。
	FrameFailed func(reason string)
	// IsOverlayWindow 判定一个原生窗口句柄是不是截图遮罩（可选）；nil 时区域识别保守跳过本进程全部窗口。
	IsOverlayWindow func(hwnd uintptr) bool
	// ---- 钉在桌面（可选，见 pins.go）：三项要么都给、要么都不给（不支持的平台与测试环境）。 ----
	// PinImage 把一张贴图开成桌面上的置顶窗（物理像素的虚拟桌面坐标）；返回前宿主调 AttachPin 登记。
	PinImage func(ctx context.Context, token string, pngData []byte, x, y, width, height int) error
	// PinShown 贴图页已把图画好：宿主显示这扇窗并停掉看护计时。
	PinShown func(windowName string)
	// PinZoom 贴图页收到滚轮：宿主以光标为锚按倍率缩放这扇窗。
	PinZoom func(windowName string, factor float64) error
	// ---- 文字识别（可选，见 ocr.go）：OCR 与 OCRInfo 都给了才支持。 ----
	// OCR 把一张 PNG 交给外部工具的 ocr 能力槽识别，返回文本；prefer 是设置里选的后端名（空 = 槽里的第一个），
	// 宿主负责临时文件与后端排序。
	OCR func(ctx context.Context, prefer string, pngData []byte) (text string, err error)
	// OCRInfo 给出 ocr 能力槽按 prefer 落定后的现状：可读名为空 = 没配置，工具条不出「文字识别」。
	OCRInfo func(prefer string) OCRInfo
	// OCRReady 文本已入仓：宿主开结果窗（可选）。
	OCRReady func(token string)
	// OCRFailed 识别失败：宿主发系统通知（可选）。
	OCRFailed func(err error)
	// ---- 发给 AI / 应用内打开（可选，见 share.go）：两个钩子各自可选，没注入的报不支持。 ----
	// SendToAI 把一张 PNG 交给宿主送进 AI 输入区（宿主负责选窗口与投递）。
	SendToAI func(image SharedImage, pngData []byte) error
	// OpenImage 把一张 PNG 交给宿主在应用内以图片标签页打开。
	OpenImage func(image SharedImage, pngData []byte) error
}

// CaptureFrameInfo 是投给遮罩页的帧元数据——只有元数据，帧字节走路由不进事件
// （v3 的窗口事件是全窗口广播）。
type CaptureFrameInfo struct {
	SessionID string  `json:"sessionId"`
	Target    string  `json:"target"` // 本事件发给哪扇遮罩窗（页面据此只认发给自己的）
	URL       string  `json:"url"`
	X         int     `json:"x"` // 显示器在虚拟桌面里的原点
	Y         int     `json:"y"`
	Width     int     `json:"width"`
	Height    int     `json:"height"`
	Scale     float64 `json:"scale"` // 有效缩放比（96 dpi = 1）
	// Restore 是本轮要恢复的上次选区（本屏本地的物理像素）：设置里开了「记住上次选区」且记下的正是
	// 这块屏时才有；页面据此直接框出选区，不用再拖一遍。
	Restore *CaptureRestore `json:"restore,omitempty"`
}

// CaptureRestore 是随帧下发的「上次选区」：本屏本地的物理像素矩形，已经钳在屏内。
type CaptureRestore struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

// CaptureOwnerInfo 是选区持有权变化的广播载荷：全局只允许一个选区，先起手的遮罩窗持有，
// 其余屏据此转被动（整屏压暗、不再起选区）。Owner 为空表示本轮尚无选区，各屏都可起手。
type CaptureOwnerInfo struct {
	SessionID string `json:"sessionId"`
	Owner     string `json:"owner"`
	Ended     bool   `json:"ended,omitempty"` // 会话已结束，所有屏释放图像，包括未操作的屏
}

// CaptureBegin 是 Begin 的结果：根壳据此增删遮罩窗，再调 Pump 投帧。
type CaptureBegin struct {
	SessionID     string
	Monitors      []Monitor // 本次涉及的显示器（已排序、带 Index）
	Create        []Monitor // 还没有遮罩窗的显示器
	Destroy       []string  // 显示器已消失、要销毁的遮罩窗名
	CursorMonitor int       // 鼠标所在显示器的 Index（不在任何屏上时为 -1）
}

// OverlayInfo 是花名册里的一扇遮罩窗（根壳据 Monitor 贴屏、据 Booted 判断冷热）。
type OverlayInfo struct {
	Name    string
	Device  string
	Monitor Monitor
	Booted  bool
	Visible bool // 本轮已经统一显示过
}

// Service 是绑定承载类型：只放确实要暴露给前端的五个方法；会话编排与资产路由在
// *Engine 上（根壳另持一份，不嵌入——嵌入了就会长出绑定）。
type Service struct {
	engine *Engine
}

// New 构造引擎与它的绑定面（同一个引擎实例的两个视角）。
func New(deps Deps) (*Service, *Engine) {
	for name, ok := range map[string]bool{
		"Logf": deps.Logf != nil, "CallerName": deps.CallerName != nil, "EmitFrame": deps.EmitFrame != nil,
		"EmitOwner":    deps.EmitOwner != nil,
		"LoadSettings": deps.LoadSettings != nil, "ClipboardWriteImage": deps.ClipboardWriteImage != nil,
		"SaveDialog": deps.SaveDialog != nil, "SessionEnded": deps.SessionEnded != nil,
		"OverlaysReady": deps.OverlaysReady != nil,
	} {
		if !ok {
			panic("screencap.New：缺少必需依赖 " + name)
		}
	}
	e := &Engine{
		deps: deps, platform: deps.Platform, buffers: map[string][]byte{}, finishGrace: finishGrace,
		shareKeep: shareKeep,
		pins:      map[string]*pinImage{}, pinWindows: map[string]string{},
		ocrTexts: map[string]string{},
	}
	return &Service{engine: e}, e
}

// overlay 是花名册条目：一扇遮罩窗对应一块显示器。窗口保活期间条目一直在。
type overlay struct {
	Name      string
	Device    string
	Monitor   Monitor
	Booted    bool // 页面回报过 booted
	Delivered bool // 本轮的帧已投给它
	Painted   bool // 它已把本轮的帧画上去
}

// frame 是会话里的一帧：已编码好的 PNG 字节（与复用的 GDI 像素缓冲解耦，下一轮抓屏不会覆盖它）。
type frame struct {
	token string
	data  []byte
	info  CaptureFrameInfo
}

// session 是一轮进行中的截图。
type session struct {
	id       string
	finished bool              // Finish 已成功，等页面收起
	shown    bool              // 全部遮罩窗已统一显示（OverlaysReady 只通知一次）
	owner    string            // 选区持有者（遮罩窗名）；"" = 本轮还没有选区，各屏都可起手
	frames   map[string]*frame // 显示器设备名 → 帧
}

// Engine 持有花名册、当前会话与帧缓冲池；所有方法可从任意 goroutine 调用。
type Engine struct {
	deps     Deps
	platform Platform
	// finishGrace 是 Finish 成功后等页面收起的宽限（测试调短）。
	finishGrace time.Duration
	// shareKeep 是发给 AI / 应用内打开的图在内存仓里的兜底留存时长（测试调短，见 share.go）。
	shareKeep time.Duration

	mu      sync.Mutex
	roster  []*overlay
	session *session

	bufMu   sync.Mutex
	buffers map[string][]byte // 显示器设备名 → 复用中的帧缓冲

	// 钉在桌面的图像仓：token → 图；窗口名 → token（见 pins.go）。
	pinWindows map[string]string
	pins       map[string]*pinImage

	// 文字识别的结果仓：token → 文本，order 是入仓顺序（见 ocr.go，只留最近几份）。
	ocrTexts map[string]string
	ocrOrder []string
}

func (e *Engine) logf(level, format string, args ...any) {
	e.deps.Logf(level, "screencap: "+format, args...)
}

// Supported 报告当前平台是否支持屏幕截图。
func (e *Engine) Supported() bool { return e.platform != nil }

// Enabled 报告用户是否开启了截图热键（config.json 的 capture.enabled，缺省开启）。
func (e *Engine) Enabled() bool { return e.Supported() && e.deps.LoadSettings().Enabled }

// Hotkey 给出归一后的截图热键。
func (e *Engine) Hotkey() string { return e.deps.LoadSettings().Hotkey }

// Idle 报告当前没有进行中的截图（空闲销毁前的判定）。
func (e *Engine) Idle() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.session == nil
}

// StandbyPlan 仅对账空闲窗口，绝不抓屏、分配帧或启动会话。宿主把计划执行与 Begin 串行。
// 热键不可用时目标清单为空。空闲回收时即使保留 WebView 也要放掉各屏的原始像素缓冲。
func (e *Engine) StandbyPlan(warm bool) (CaptureBegin, error) {
	if !e.Idle() {
		return CaptureBegin{}, ErrBusy
	}
	var monitors []Monitor
	if warm && e.platform != nil {
		var err error
		monitors, err = e.platform.Monitors()
		if err != nil {
			return CaptureBegin{}, err
		}
		SortMonitors(monitors)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.session != nil {
		return CaptureBegin{}, ErrBusy
	}
	e.bufMu.Lock()
	clear(e.buffers)
	e.bufMu.Unlock()
	create, destroy := reconcile(e.roster, monitors)
	return CaptureBegin{Create: create, Destroy: destroy}, nil
}

// Begin 开始一轮截图：枚举显示器 → 各屏并行抓帧 → 帧入仓 → 与花名册对账。
// 抓帧发生在任何遮罩出现之前，拿到的是「按键那一刻」的屏幕。
func (e *Engine) Begin() (CaptureBegin, error) {
	e.mu.Lock()
	if e.platform == nil {
		e.mu.Unlock()
		return CaptureBegin{}, ErrUnsupported
	}
	if e.session != nil {
		e.mu.Unlock()
		return CaptureBegin{}, ErrBusy
	}
	s := &session{id: newToken(8), frames: map[string]*frame{}}
	e.session = s
	for _, ov := range e.roster {
		ov.Delivered, ov.Painted = false, false
	}
	e.mu.Unlock()

	monitors, err := e.platform.Monitors()
	if err != nil {
		e.abort()
		return CaptureBegin{}, fmt.Errorf("枚举显示器失败：%w", err)
	}
	SortMonitors(monitors)
	if len(monitors) == 0 {
		e.abort()
		return CaptureBegin{}, errors.New("没有可用的显示器")
	}
	started := time.Now()
	settings := e.deps.LoadSettings()
	pngs := make([][]byte, len(monitors))
	errs := make([]error, len(monitors))
	var wg sync.WaitGroup
	for i := range monitors {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			m := monitors[i]
			buf, err := e.buffer(m.Device, m.Width, m.Height)
			if err != nil {
				errs[i] = err
				return
			}
			f, err := e.grab(m, buf, settings.IncludeCursor)
			if err != nil {
				errs[i] = err
				return
			}
			// 页面按「帧的一个像素 = 显示器的一个物理像素」取图与导出，两者必须严格相等。
			if f.Width != m.Width || f.Height != m.Height || len(f.Pix) != m.Width*m.Height*4 {
				errs[i] = fmt.Errorf("帧与显示器尺寸不一致（帧 %dx%d、%d 字节；显示器 %dx%d）",
					f.Width, f.Height, len(f.Pix), m.Width, m.Height)
				return
			}
			// 编码放进本屏的并行 goroutine：多屏不串行叠加，编码完也不再把帧绑在复用的 GDI 缓冲上。
			pngs[i], errs[i] = encodeFramePNG(f)
		}(i)
	}
	wg.Wait()
	var pngBytes int64
	for i, err := range errs {
		if err != nil {
			e.abort()
			return CaptureBegin{}, fmt.Errorf("抓取显示器 %s 失败：%w", monitors[i].Device, err)
		}
		pngBytes += int64(len(pngs[i]))
	}

	e.mu.Lock()
	for i, m := range monitors {
		info := CaptureFrameInfo{
			SessionID: s.id, X: m.X, Y: m.Y, Width: m.Width, Height: m.Height, Scale: m.Scale,
			Restore: restoreFor(m, settings),
		}
		token := newToken(16)
		info.URL = FramePrefix + token + ".png"
		s.frames[m.Device] = &frame{token: token, data: pngs[i], info: info}
	}
	create, destroy := reconcile(e.roster, monitors)
	e.mu.Unlock()

	cursor := -1
	if x, y, err := e.platform.CursorPosition(); err == nil {
		if _, idx := MonitorAt(monitors, x, y); idx >= 0 {
			cursor = monitors[idx].Index
		}
	}
	pixels := 0
	for _, m := range monitors {
		pixels += m.Width * m.Height
	}
	e.logf("info", "抓帧完成：%d 块显示器共 %.1f 百万像素，PNG %.1f MB，耗时 %v", len(monitors), float64(pixels)/1e6, float64(pngBytes)/(1024*1024), time.Since(started).Round(time.Millisecond))
	return CaptureBegin{SessionID: s.id, Monitors: monitors, Create: create, Destroy: destroy, CursorMonitor: cursor}, nil
}

// abort 放弃一轮还没建立起来的截图（抓帧失败等）。
func (e *Engine) abort() {
	e.mu.Lock()
	e.session = nil
	e.mu.Unlock()
}

// restoreFor 给出显示器 m 本轮要恢复的选区：记下的正是这块屏、开关开着才恢复；矩形钳到当前屏内
// （分辨率变小后可能被裁掉一截），裁完太小的当没有。换过显示器排列也不受影响——记的是屏内相对位置。
func restoreFor(m Monitor, s Settings) *CaptureRestore {
	last := NormalizeSelection(s.LastSelection)
	if !s.RememberSelection || last == nil || last.Device != m.Device {
		return nil
	}
	x0 := clamp(last.X, 0, m.Width)
	y0 := clamp(last.Y, 0, m.Height)
	x1 := clamp(last.X+last.Width, 0, m.Width)
	y1 := clamp(last.Y+last.Height, 0, m.Height)
	if x1-x0 < minRestore || y1-y0 < minRestore {
		return nil
	}
	return &CaptureRestore{X: x0, Y: y0, Width: x1 - x0, Height: y1 - y0}
}

func clamp(v, lo, hi int) int {
	return max(lo, min(v, hi))
}

// RememberSelection 记住调用方遮罩屏上刚截走的一块选区（本屏本地的物理像素）。设置里关了
// 「记住上次选区」或宿主没给存储时什么都不做；尺寸离谱的报错，不写进配置。
func (e *Engine) RememberSelection(ctx context.Context, x, y, width, height int) error {
	name := e.deps.CallerName(ctx)
	if name == "" {
		return errors.New("无法识别调用方窗口")
	}
	e.mu.Lock()
	ov := e.find(name)
	e.mu.Unlock()
	if ov == nil {
		return errors.New("当前窗口不是截图遮罩")
	}
	if e.deps.SaveLastSelection == nil || !e.deps.LoadSettings().RememberSelection {
		return nil
	}
	if width < minRestore || height < minRestore || width > maxPixels || height > maxPixels {
		return fmt.Errorf("选区尺寸无效（%dx%d）", width, height)
	}
	sel := CaptureSelection{Device: ov.Device, X: x, Y: y, Width: width, Height: height}
	if NormalizeSelection(&sel) == nil {
		return errors.New("选区坐标无效")
	}
	if err := e.deps.SaveLastSelection(sel); err != nil {
		e.logf("warn", "记住截图选区失败：%v", err)
		return fmt.Errorf("记住截图选区失败：%w", err)
	}
	return nil
}

// Attach 登记根壳刚建好的遮罩窗。
func (e *Engine) Attach(name, device string, m Monitor) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, ov := range e.roster {
		if ov.Name == name {
			ov.Device, ov.Monitor = device, m
			return
		}
	}
	e.roster = append(e.roster, &overlay{Name: name, Device: device, Monitor: m})
}

// Detach 摘掉一扇已经关闭的遮罩窗；它独占的帧缓冲一并归还。
func (e *Engine) Detach(name string) {
	e.mu.Lock()
	kept := e.roster[:0]
	var device string
	for _, ov := range e.roster {
		if ov.Name == name {
			device = ov.Device
			continue
		}
		kept = append(kept, ov)
	}
	e.roster = kept
	still := false
	for _, ov := range e.roster {
		still = still || ov.Device == device
	}
	e.mu.Unlock()
	if device != "" && !still {
		e.bufMu.Lock()
		delete(e.buffers, device)
		e.bufMu.Unlock()
	}
}

// Overlays 返回花名册快照。
func (e *Engine) Overlays() []OverlayInfo {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]OverlayInfo, 0, len(e.roster))
	for _, ov := range e.roster {
		out = append(out, OverlayInfo{Name: ov.Name, Device: ov.Device, Monitor: ov.Monitor, Booted: ov.Booted,
			Visible: e.session != nil && e.session.shown})
	}
	return out
}

// Progress 处理遮罩页的进度回报：booted 只登记；painted 记账；failed 立即清会话并通知根壳收起与提示。
// 全部遮罩窗都画好的那一刻经 OverlaysReady 通知根壳统一显示（一轮只通知一次），之后 show 恒为真。
// painted / failed 带 ":<sessionId>" 时只作用于该会话，上一轮的迟到回报不会误标或误杀新一轮。
// 返回调用方的窗口名——页面据此只认发给自己的 capture-frame。
func (e *Engine) Progress(ctx context.Context, stage string) (name string, show bool, err error) {
	name = e.deps.CallerName(ctx)
	if name == "" {
		return "", false, errors.New("无法识别调用方窗口")
	}
	base, sid := splitStage(stage)
	e.mu.Lock()
	ov := e.find(name)
	if ov == nil {
		e.mu.Unlock()
		return "", false, errors.New("当前窗口不是截图遮罩")
	}
	booted := base == StageBooted
	switch base {
	case StageBooted:
		// 页面在一轮截图进行中重新启动（渲染进程崩溃后恢复）：这一扇按「还没投帧」重新记账，
		// 下面的 Pump 会把本轮的帧再投一次——否则新页面拿不到帧，而已显示的置顶遮罩收不掉。
		if ov.Delivered {
			ov.Delivered, ov.Painted = false, false
		}
		ov.Booted = true
	case StagePainted:
		if ov.Delivered && e.session != nil && (sid == "" || sid == e.session.id) {
			ov.Painted = true
		}
	case StageFailed:
		s := e.session
		if s == nil || (sid != "" && sid != s.id) {
			// 会话已不在或不是这一轮的失败回报：幂等忽略，绝不动正在跑的新一轮。
			show = s != nil && s.shown
			e.mu.Unlock()
			return name, show, nil
		}
		e.session = nil
		reason := fmt.Sprintf("窗口 %s 加载截图画面失败（已重试一次）", name)
		e.mu.Unlock()
		e.logf("warn", "截图帧加载失败，本轮收起：%s", reason)
		// 与 Dismiss 同口径先清会话、调 SessionEnded（根壳据此清 awaiting、隐藏遮罩、起空闲计时），
		// 再弹通知——用户不用等 12 秒看护超时，也不会因会话残留按热键没反应。
		e.deps.SessionEnded()
		e.deps.EmitOwner(CaptureOwnerInfo{SessionID: s.id, Ended: true})
		if e.deps.FrameFailed != nil {
			e.deps.FrameFailed(reason)
		}
		return name, false, nil
	default:
		e.mu.Unlock()
		return "", false, fmt.Errorf("未知的进度阶段：%q", stage)
	}
	e.mu.Unlock()
	e.Pump()
	if booted {
		e.announceOwner()
	}
	e.mu.Lock()
	ready := false
	if s := e.session; s != nil && !s.shown && e.allPainted() {
		s.shown, ready = true, true
	}
	show = e.session != nil && e.session.shown
	e.mu.Unlock()
	if ready {
		e.deps.OverlaysReady()
	}
	return name, show, nil
}

// announceOwner 把当前的持有者再广播一遍：刚回报 booted 的遮罩页可能是这一轮开始之后才启动的（冷启动有先有后、
// 渲染进程恢复），没听过之前那次广播——不补一条，它加载完帧会以为各屏都能起手，放大镜照常跟着指针走，
// 直到按下才发现别的屏持有。没人持有时也广播（持有者为空），页面据此确认自己可以起手；已经在场的页面收到
// 重复的快照只是把状态重画一遍。
func (e *Engine) announceOwner() {
	e.mu.Lock()
	var info CaptureOwnerInfo
	if s := e.session; s != nil {
		info = CaptureOwnerInfo{SessionID: s.id, Owner: s.owner}
	}
	e.mu.Unlock()
	if info.SessionID != "" {
		e.deps.EmitOwner(info)
	}
}

// Pump 把帧投给「页面已启动、本轮还没投递」的遮罩窗，返回是否全部画好。
func (e *Engine) Pump() (allPainted bool) {
	var emits []CaptureFrameInfo
	e.mu.Lock()
	if e.session != nil {
		for _, ov := range e.roster {
			f := e.session.frames[ov.Device]
			if f == nil || !ov.Booted || ov.Delivered {
				continue
			}
			ov.Delivered = true
			info := f.info
			info.Target = ov.Name
			emits = append(emits, info)
		}
	}
	allPainted = e.allPainted()
	e.mu.Unlock()
	for _, info := range emits {
		e.deps.EmitFrame(info.Target, info)
	}
	return allPainted
}

// allPainted 判定本轮全部遮罩窗都已把帧画上去；调用方持锁。花名册要与本轮的帧一一对应：
// 某块屏的窗口没建成（或刚被摘掉）时不能算「全部画好」，否则其余屏先冻结显示、那一块屏照旧是活的。
func (e *Engine) allPainted() bool {
	if e.session == nil || len(e.roster) == 0 {
		return false
	}
	painted := make(map[string]bool, len(e.roster))
	for _, ov := range e.roster {
		if !ov.Delivered || !ov.Painted {
			return false
		}
		if _, ok := e.session.frames[ov.Device]; !ok {
			return false
		}
		painted[ov.Device] = true
	}
	for device := range e.session.frames {
		if !painted[device] {
			return false
		}
	}
	return true
}

func (e *Engine) find(name string) *overlay {
	for _, ov := range e.roster {
		if ov.Name == name {
			return ov
		}
	}
	return nil
}

// Active 报告是否有进行中的截图。
func (e *Engine) Active() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.session != nil
}

// RegionAt 给出虚拟桌面坐标点上「别的程序的」顶层窗口矩形；没有进行中的截图时恒返回未命中。
func (e *Engine) RegionAt(x, y int) *CaptureRegion {
	out := &CaptureRegion{}
	if e.platform == nil || !e.Active() {
		return out
	}
	r, ok := e.platform.RegionAt(x, y, e.deps.IsOverlayWindow)
	if !ok {
		return out
	}
	out.Found, out.X, out.Y, out.Width, out.Height = true, r.X, r.Y, r.Width, r.Height
	return out
}

// Claim 认领本轮截图的选区：全局只允许一个选区，先起手的遮罩窗锁定为持有者，其余屏转被动。
// 已有持有者时不做抢占，返回当前持有者窗口名；页面据返回值判断自己是不是起手屏。
func (e *Engine) Claim(ctx context.Context) (string, error) {
	name := e.deps.CallerName(ctx)
	if name == "" {
		return "", errors.New("无法识别调用方窗口")
	}
	e.mu.Lock()
	s := e.session
	if s == nil {
		e.mu.Unlock()
		return "", ErrNoSession
	}
	if e.find(name) == nil {
		e.mu.Unlock()
		return "", errors.New("当前窗口不是截图遮罩")
	}
	if s.owner != "" {
		owner := s.owner
		e.mu.Unlock()
		return owner, nil
	}
	s.owner = name
	info := CaptureOwnerInfo{SessionID: s.id, Owner: name}
	e.mu.Unlock()
	e.deps.EmitOwner(info)
	return name, nil
}

// Release 让出选区持有权（持有者把选区取消 / 撤销回无选区时调用）；不是持有者时无操作。
func (e *Engine) Release(ctx context.Context) error {
	name := e.deps.CallerName(ctx)
	if name == "" {
		return errors.New("无法识别调用方窗口")
	}
	e.mu.Lock()
	s := e.session
	if s == nil || s.owner != name {
		e.mu.Unlock()
		return nil
	}
	s.owner = ""
	info := CaptureOwnerInfo{SessionID: s.id, Owner: ""}
	e.mu.Unlock()
	e.deps.EmitOwner(info)
	return nil
}

// Dismiss 收起本轮截图并通知根壳隐藏遮罩窗；帧路由随之失效。没有进行中的截图也照样通知——
// 它是「确保没有截图在进行、没有遮罩露着」的幂等收口：万一遮罩在没有会话的情况下显示出来
// （看护计时与统一显示前后脚、系统还原了它最小化的窗口），页面的 Esc 靠它把窗口藏回去。
func (e *Engine) Dismiss() error {
	e.mu.Lock()
	s := e.session
	e.session = nil
	e.mu.Unlock()
	e.deps.SessionEnded()
	if s != nil {
		e.deps.EmitOwner(CaptureOwnerInfo{SessionID: s.id, Ended: true})
	}
	return nil
}

// buffer 取某块显示器的复用帧缓冲（尺寸变化时重新分配）。面积闸必须设在这里：Begin 是先求值
// 实参再调 Grab 的，Grab 里的同一道闸拦不住这次分配——显示器热插拔 / DPI 切换瞬间报出的离谱
// 尺寸会让 make 直接申请几十 GB（runtime fatal error，recover 不回来）。
func (e *Engine) buffer(device string, width, height int) ([]byte, error) {
	if width <= 0 || height <= 0 || int64(width)*int64(height) > maxPixels {
		return nil, fmt.Errorf("尺寸无效（%dx%d）", width, height)
	}
	need := width * height * 4
	e.bufMu.Lock()
	defer e.bufMu.Unlock()
	if buf := e.buffers[device]; cap(buf) >= need {
		return buf[:need], nil
	}
	buf := make([]byte, need)
	e.buffers[device] = buf
	return buf, nil
}

// Middleware 拦截帧路由（/<FramePrefix>/<token>.png），其余请求原样交给 next。
// token 只在签发它的那轮截图内有效；只收 GET / HEAD，响应不缓存。
func (e *Engine) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, FramePrefix) || !strings.HasSuffix(r.URL.Path, ".png") {
			next.ServeHTTP(w, r)
			return
		}
		e.serveFrame(w, r)
	})
}

func (e *Engine) serveFrame(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	token := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, FramePrefix), ".png")
	// 钉在桌面的贴图与帧共用这条路由：token 带前缀的查贴图仓，其余查本轮的帧。
	if data, ok := e.pinData(token); ok {
		servePNG(w, r, data)
		return
	}
	e.mu.Lock()
	var f *frame
	if e.session != nil {
		for _, cand := range e.session.frames {
			if cand.token == token && token != "" {
				f = cand
				break
			}
		}
	}
	e.mu.Unlock()
	if f == nil {
		http.NotFound(w, r)
		return
	}
	servePNG(w, r, f.data)
}

// servePNG 回一张 PNG：只收 GET / HEAD，不缓存，单次写完（Wails 的资产管线在处理器没写状态时默认回 501）。
func servePNG(w http.ResponseWriter, r *http.Request, data []byte) {
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", fmt.Sprint(len(data)))
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(data)
}

// CaptureRegion 是 ScreenCaptureRegionAt 的返回：点的自动识别结果（虚拟桌面物理坐标）。
type CaptureRegion struct {
	Found  bool `json:"found"`
	X      int  `json:"x"`
	Y      int  `json:"y"`
	Width  int  `json:"width"`
	Height int  `json:"height"`
}

// CaptureFinishResult 是 ScreenCaptureFinish 的返回。
type CaptureFinishResult struct {
	OK       bool   `json:"ok"`
	Canceled bool   `json:"canceled"` // 用户取消了保存对话框（页面保持在本轮截图）
	Copied   bool   `json:"copied"`
	Path     string `json:"path"`
	Message  string `json:"message"`
}

// Finish 完成本轮截图：copy 写剪贴板；save 在设了快速保存目录时直接落盘，否则弹对话框；
// save-as 一律弹对话框。成功后本轮进入「已完成、待收起」，由页面调 Dismiss。
func (e *Engine) Finish(ctx context.Context, dataURL, action, hint string) (*CaptureFinishResult, error) {
	e.mu.Lock()
	s := e.session
	if s == nil {
		e.mu.Unlock()
		return nil, ErrNoSession
	}
	if s.finished {
		e.mu.Unlock()
		return nil, errors.New("本轮截图已完成")
	}
	s.finished = true
	e.mu.Unlock()

	out, err := e.finish(ctx, dataURL, action, hint)
	if err != nil || (out != nil && out.Canceled) {
		e.mu.Lock()
		if e.session == s {
			s.finished = false // 出错或用户取消：允许页面重来
		}
		e.mu.Unlock()
		return out, err
	}
	if out != nil {
		e.logf("info", "截图完成：动作=%s 已复制=%v 路径=%q", action, out.Copied, out.Path)
		// 成功后等页面来收起。页面在这期间崩溃 / 重载就来不了了，会话会一直挂着、热键从此
		// 只报 ErrBusy——到点兜底收起（页面正常收起时这里什么都不做）。
		time.AfterFunc(e.finishGrace, func() {
			e.mu.Lock()
			still := e.session == s
			e.mu.Unlock()
			if still {
				_ = e.Dismiss()
			}
		})
	}
	return out, nil
}

func (e *Engine) finish(ctx context.Context, dataURL, action, hint string) (*CaptureFinishResult, error) {
	switch action {
	case "copy", "save", "save-as":
	default:
		return nil, fmt.Errorf("未知的完成动作：%q", action)
	}
	pngData, err := DecodeDataURL(dataURL)
	if err != nil {
		return nil, err
	}
	settings := e.deps.LoadSettings()
	out := &CaptureFinishResult{}
	if action == "copy" {
		if err := e.deps.ClipboardWriteImage(pngData); err != nil {
			return nil, fmt.Errorf("写入剪贴板失败：%w", err)
		}
		out.OK, out.Copied, out.Message = true, true, "已复制到剪贴板"
		return out, nil
	}
	path := strings.TrimSpace(settings.SaveDir)
	if action == "save-as" || path == "" {
		// 另存为的默认文件名与快速保存同一个口径（页面按选区生成的「截图 日期 时间 宽×高」）。
		dialog, err := e.deps.SaveDialog(ctx, SafeBaseName(hint, ScreenshotName(time.Now()))+".png")
		if err != nil {
			return nil, err
		}
		if dialog == "" {
			return &CaptureFinishResult{Canceled: true}, nil
		}
		path = dialog
	} else {
		// UniqueFilename 已经返回完整路径（目录 + 重名加序号的文件名），不要再拼目录。
		path = UniqueFilename(path, SafeBaseName(hint, ScreenshotName(time.Now())), ".png")
	}
	if err := writeFile(path, pngData); err != nil {
		return nil, fmt.Errorf("保存截图失败：%w", err)
	}
	out.OK, out.Path = true, path
	out.Message = "已保存到 " + path
	if settings.CopyOnSave {
		if err := e.deps.ClipboardWriteImage(pngData); err != nil {
			e.logf("warn", "保存后复制到剪贴板失败：%v", err)
			out.Message += "（复制到剪贴板失败）"
		} else {
			out.Copied = true
		}
	}
	return out, nil
}

// CaptureSettingsView 是 GetScreenCaptureSettings 的返回：设置真源与热键的真实注册状态。
type CaptureSettingsView struct {
	Supported         bool   `json:"supported"`
	Enabled           bool   `json:"enabled"`
	Hotkey            string `json:"hotkey"`
	HotkeyRegistered  bool   `json:"hotkeyRegistered"`
	SaveDir           string `json:"saveDir"`
	CopyOnSave        bool   `json:"copyOnSave"`
	DefaultSaveDir    string `json:"defaultSaveDir"`
	IncludeCursor     bool   `json:"includeCursor"`
	RememberSelection bool   `json:"rememberSelection"`
	// OcrBackend 是文字识别实际会用的那家的可读名（「来源/工具」）；空 = 没配置。
	OcrBackend string `json:"ocrBackend"`
	// OcrChoice 是设置里选的后端名（ocr 槽内唯一；空 = 槽里的第一个）。设置页下拉回显它。
	OcrChoice string `json:"ocrChoice"`
	// OcrBackends 是 ocr 槽里配置的全部后端（设置页下拉的选项）；空 = 没配置。
	OcrBackends []OCRBackend `json:"ocrBackends"`
}

func (e *Engine) settingsView() *CaptureSettingsView {
	s := e.deps.LoadSettings()
	ocr := e.OCRInfo()
	view := &CaptureSettingsView{
		Enabled: s.Enabled, Hotkey: s.Hotkey, SaveDir: s.SaveDir, CopyOnSave: s.CopyOnSave,
		IncludeCursor: s.IncludeCursor, RememberSelection: s.RememberSelection,
		OcrBackend: ocr.Label, OcrChoice: ocr.Choice, OcrBackends: ocr.Backends,
	}
	if e.platform != nil {
		view.Supported = true
		view.DefaultSaveDir = e.platform.DefaultSaveDir()
	}
	if e.deps.HotkeyRegistered != nil {
		view.HotkeyRegistered = e.deps.HotkeyRegistered()
	}
	return view
}

// ---- 绑定面（Service：只放前端要调的方法）----

// ScreenCaptureProgress 是遮罩页的进度握手：stage 取 booted / painted[:sessionId] / failed[:sessionId]；
// 返回本窗口名，页面据此只认发给自己的 capture-frame。
func (s *Service) ScreenCaptureProgress(ctx context.Context, stage string) (string, error) {
	name, _, err := s.engine.Progress(ctx, stage)
	return name, err
}

// ScreenCaptureRegionAt 给出虚拟桌面坐标点上「别的程序的」顶层窗口矩形（选区的自动识别）。
func (s *Service) ScreenCaptureRegionAt(x, y int) (*CaptureRegion, error) {
	return s.engine.RegionAt(x, y), nil
}

// ScreenCaptureFinish 完成本轮截图（copy / save / save-as）。
func (s *Service) ScreenCaptureFinish(ctx context.Context, dataURL, action, hint string) (*CaptureFinishResult, error) {
	return s.engine.Finish(ctx, dataURL, action, hint)
}

// ScreenCaptureDismiss 收起遮罩：取消截图，或完成后的收尾。
func (s *Service) ScreenCaptureDismiss() error {
	return s.engine.Dismiss()
}

// ScreenCaptureClaim 认领本轮截图的选区（先起手屏锁定）：返回当前持有者的窗口名，
// 页面据此判断自己是不是起手屏（不是则转被动，不再起选区）。
func (s *Service) ScreenCaptureClaim(ctx context.Context) (string, error) {
	return s.engine.Claim(ctx)
}

// ScreenCaptureRelease 让出选区持有权（本页把选区清回无选区时）。
func (s *Service) ScreenCaptureRelease(ctx context.Context) error {
	return s.engine.Release(ctx)
}

// ScreenCapturePin 把选区（dataURL 是页面合成的 PNG）钉在桌面：开成一扇置顶贴图窗，落在虚拟桌面的
// (x, y)，按 width × height 物理像素 1:1 显示（见 pins.go）。
func (s *Service) ScreenCapturePin(ctx context.Context, dataURL string, x, y, width, height int) error {
	return s.engine.Pin(ctx, dataURL, x, y, width, height)
}

// ScreenCapturePinReady 贴图页的握手：图已取到并画好，宿主据此显示窗口。
func (s *Service) ScreenCapturePinReady(ctx context.Context) error {
	return s.engine.PinReady(ctx)
}

// ScreenCapturePinZoom 贴图窗的滚轮缩放：以光标为锚，factor 是这一下的倍率。
func (s *Service) ScreenCapturePinZoom(ctx context.Context, factor float64) error {
	return s.engine.ZoomPin(ctx, factor)
}

// ScreenCapturePinCopy 把调用方贴图窗里的图写进剪贴板。
func (s *Service) ScreenCapturePinCopy(ctx context.Context) error {
	return s.engine.CopyPin(ctx)
}

// ScreenCapturePinSave 另存调用方贴图窗里的图（弹保存对话框）。
func (s *Service) ScreenCapturePinSave(ctx context.Context) (*CaptureFinishResult, error) {
	return s.engine.SavePin(ctx)
}

// GetScreenCaptureSettings 读截图设置与热键的真实注册状态。
func (s *Service) GetScreenCaptureSettings() (*CaptureSettingsView, error) {
	return s.engine.settingsView(), nil
}

// SaveScreenCaptureSettings 保存设置页改的那几项截图设置（保存目录 / 保存时复制 / 鼠标指针入图 / 记住上次选区 /
// 文字识别用哪家），返回落定后的设置视图。热键与总开关不在这里改（走统一的全局快捷键设置）。
func (s *Service) SaveScreenCaptureSettings(saveDir string, copyOnSave, includeCursor, rememberSelection bool, ocrChoice string) (*CaptureSettingsView, error) {
	return s.engine.SaveOptions(SaveOptions{
		SaveDir: saveDir, CopyOnSave: copyOnSave, IncludeCursor: includeCursor, RememberSelection: rememberSelection, OCRChoice: ocrChoice,
	})
}

// ScreenCaptureRememberSelection 记住刚截走的选区（本屏本地的物理像素）：开了「记住上次选区」时，
// 下一轮在同一块屏上直接框出它。
func (s *Service) ScreenCaptureRememberSelection(ctx context.Context, x, y, width, height int) error {
	return s.engine.RememberSelection(ctx, x, y, width, height)
}

// ScreenCaptureReleaseImage 释放一张发给 AI / 应用内打开的图（主窗口的页面用完后调）。
func (s *Service) ScreenCaptureReleaseImage(token string) error {
	return s.engine.ReleaseImage(token)
}

// ScreenCaptureToAI 把选区图（连同标注）交给主窗口的 AI 输入区：作为一张图片附件进输入区，不自动发送。
// 受理即返回；主窗口取图与附加由宿主经窗口事件安排。
func (s *Service) ScreenCaptureToAI(dataURL string) error {
	return s.engine.ToAI(dataURL)
}

// ScreenCaptureOpenInApp 把选区图交给主窗口，以图片标签页打开。
func (s *Service) ScreenCaptureOpenInApp(dataURL string) error {
	return s.engine.OpenInApp(dataURL)
}

// ScreenCaptureOCR 受理一次文字识别：dataURL 是页面合成的选区图（PNG）。立即返回、不等结果——
// 识别在后台按外部工具的 ocr 能力槽做，完成后宿主开结果窗，失败发系统通知（见 ocr.go）。
func (s *Service) ScreenCaptureOCR(dataURL string) error {
	return s.engine.OCR(dataURL)
}

// ScreenCaptureOCRText 结果窗按 token 取识别出的文本。
func (s *Service) ScreenCaptureOCRText(token string) (string, error) {
	return s.engine.OCRText(token)
}

// newToken 生成 n 字节的十六进制随机串；帧 token 与会话 id 都靠它不可猜。
func newToken(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		// crypto/rand 失败在桌面进程里等于系统已不可用；退回时间戳只为不 panic，
		// 此时帧路由可能可被猜中，但下一轮 Begin 会重新签发。
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

// writeFile 落盘 PNG：不写进应用的私密数据目录（与 fsops.SaveDataURL 同口径）；原子替换，
// 对话框选定的已有文件按用户在对话框里的确认覆盖。
func writeFile(path string, data []byte) error {
	if appdata.BlocksTurnReview(path, false) {
		return errors.New("不能保存到应用的私密数据目录")
	}
	if dir := filepath.Dir(path); dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	return atomfile.WriteFileAtomicMode(path, data, 0o644)
}
