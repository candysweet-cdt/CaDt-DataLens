package screencap

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- 测试替身 ----

// fakePlatform 是内存里的操作系统：显示器清单、抓屏、区域识别都按预设回答，并记录调用。
type fakePlatform struct {
	mu       sync.Mutex
	monitors []Monitor
	grabErr  error
	// badFrame 让 Grab 回一帧与显示器尺寸对不上的像素（帧尺寸校验用）。
	badFrame bool
	cursor   [2]int
	region   Rect
	regionOK bool
	grabs    int
	// cursorGrabs 是「带鼠标指针」的抓帧次数（设置了指针入图时每块屏一次）。
	cursorGrabs int
	// bufByDevice 按显示器记历次 Grab 收到的缓冲，用来验证复用。各屏是并行抓的，
	// 记成单个列表的话先后顺序不定（曾让断言按下标配对时约 5% 概率红）。
	bufByDevice map[string][][]byte
}

func (f *fakePlatform) Monitors() ([]Monitor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Monitor(nil), f.monitors...), nil
}

// Grab 用「10 + 显示器序号」填满整帧：不同显示器的帧内容不同，路由取错帧时测试能看出来。
func (f *fakePlatform) Grab(m Monitor, buf []byte) (Frame, error) {
	return f.grab(m, buf, false)
}

// GrabWithCursor 同 Grab，只是记下「这次抓帧要带鼠标指针」（设置了指针入图时每块屏一次）。
func (f *fakePlatform) GrabWithCursor(m Monitor, buf []byte) (Frame, error) {
	return f.grab(m, buf, true)
}

func (f *fakePlatform) grab(m Monitor, buf []byte, withCursor bool) (Frame, error) {
	f.mu.Lock()
	f.grabs++
	if withCursor {
		f.cursorGrabs++
	}
	if f.bufByDevice == nil {
		f.bufByDevice = map[string][][]byte{}
	}
	f.bufByDevice[m.Device] = append(f.bufByDevice[m.Device], buf)
	err, bad := f.grabErr, f.badFrame
	f.mu.Unlock()
	if err != nil {
		return Frame{}, err
	}
	if bad {
		return Frame{Pix: make([]byte, 8), Width: m.Width, Height: m.Height}, nil
	}
	need := m.Width * m.Height * 4
	if cap(buf) < need {
		buf = make([]byte, need)
	}
	pix := buf[:need]
	for i := range pix {
		pix[i] = byte(10 + m.Index)
	}
	return Frame{Pix: pix, Width: m.Width, Height: m.Height}, nil
}

func (f *fakePlatform) CursorPosition() (int, int, error) { return f.cursor[0], f.cursor[1], nil }

func (f *fakePlatform) RegionAt(x, y int, isOverlay func(hwnd uintptr) bool) (Rect, bool) {
	return f.region, f.regionOK
}

func (f *fakePlatform) DefaultSaveDir() string { return `C:\Users\t\Pictures\Screenshots` }

type ctxName struct{}

func withName(name string) context.Context {
	return context.WithValue(context.Background(), ctxName{}, name)
}

// testEnv 把引擎、绑定面与记录回调收在一处。
type testEnv struct {
	engine   *Engine
	service  *Service
	platform *fakePlatform
	settings Settings

	emitted []CaptureFrameInfo
	owners  []CaptureOwnerInfo
	ended   int
	ready   int
	failed  []string
	clip    [][]byte
	saved   []CaptureSelection
	dialog  func(ctx context.Context, defaultName string) (string, error)
}

var twoMonitors = []Monitor{
	{Device: `\\.\DISPLAY2`, X: -800, Y: 0, Width: 800, Height: 600},
	{Device: `\\.\DISPLAY1`, X: 0, Y: 0, Width: 400, Height: 300, Primary: true},
}

func newEnv(t *testing.T) *testEnv {
	t.Helper()
	env := &testEnv{platform: &fakePlatform{monitors: append([]Monitor(nil), twoMonitors...)}, settings: DefaultSettings()}
	env.platform.cursor = [2]int{120, 40}
	svc, eng := New(Deps{
		Logf:                func(level, format string, args ...any) { t.Logf("[%s] %s", level, fmt.Sprintf(format, args...)) },
		Platform:            env.platform,
		CallerName:          func(ctx context.Context) string { name, _ := ctx.Value(ctxName{}).(string); return name },
		EmitFrame:           func(name string, info CaptureFrameInfo) { env.emitted = append(env.emitted, info) },
		EmitOwner:           func(info CaptureOwnerInfo) { env.owners = append(env.owners, info) },
		LoadSettings:        func() Settings { return env.settings },
		HotkeyRegistered:    func() bool { return true },
		ClipboardWriteImage: func(data []byte) error { env.clip = append(env.clip, data); return nil },
		SaveDialog: func(ctx context.Context, defaultName string) (string, error) {
			if env.dialog != nil {
				return env.dialog(ctx, defaultName)
			}
			return "", nil
		},
		SessionEnded:  func() { env.ended++ },
		OverlaysReady: func() { env.ready++ },
		FrameFailed:   func(reason string) { env.failed = append(env.failed, reason) },
		SaveLastSelection: func(sel CaptureSelection) error {
			env.saved = append(env.saved, sel)
			return nil
		},
	})
	env.service, env.engine = svc, eng
	env.engine.finishGrace = time.Hour // 默认 10 秒的「等页面收起」宽限会越过用例的寿命；专门的用例自己调短
	return env
}

// attachAll 把 Begin 结果里要新建的显示器都登记成遮罩窗：首扇叫 capture，其余 capture-N。
func (env *testEnv) attachAll(res CaptureBegin) map[string]Monitor {
	byName := map[string]Monitor{}
	for _, m := range res.Create {
		name := "capture"
		if m.Index > 0 {
			name = fmt.Sprintf("capture-%d", m.Index+1)
		}
		env.engine.Attach(name, m.Device, m)
		byName[name] = m
	}
	return byName
}

// bootAll 走完两扇遮罩窗的启动握手（不走上屏）。
func (env *testEnv) bootAll(t *testing.T, names ...string) {
	t.Helper()
	for _, name := range names {
		if _, show, err := env.engine.Progress(withName(name), StageBooted); err != nil || show {
			t.Fatalf("booted(%s) = show %v, err %v；此时不该显示", name, show, err)
		}
	}
}

func fetchFrame(t *testing.T, eng *Engine, url string, method string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(method, url, nil)
	eng.Middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot) // 没被帧路由接管的请求会走到这里
	})).ServeHTTP(rec, req)
	return rec
}

func newWailsLikeRecorder() *wailsLikeRecorder {
	return &wailsLikeRecorder{header: http.Header{}}
}

// wailsLikeRecorder 模拟 Wails 资产管线的应答写入器：处理器始终没写状态码时最终回 501
// （httptest 的记录器初值就是 200，测不出「忘了 WriteHeader」）。
type wailsLikeRecorder struct {
	header  http.Header
	status  int
	written bool
	body    bytes.Buffer
}

func (r *wailsLikeRecorder) Header() http.Header { return r.header }
func (r *wailsLikeRecorder) WriteHeader(code int) {
	if r.written {
		return
	}
	r.status, r.written = code, true
}
func (r *wailsLikeRecorder) Write(p []byte) (int, error) {
	if !r.written {
		r.WriteHeader(http.StatusOK) // net/http 的隐式 200
	}
	return r.body.Write(p)
}

// result 给出管线最终回给 WebView 的状态码。
func (r *wailsLikeRecorder) result() int {
	if !r.written {
		return http.StatusNotImplemented
	}
	return r.status
}

func tinyPNG(t *testing.T) string {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewNRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

// ---- 引擎 ----

func TestBeginGrabsEveryMonitorAndAsksForOneOverlayEach(t *testing.T) {
	env := newEnv(t)
	res, err := env.engine.Begin()
	if err != nil {
		t.Fatalf("Begin：%v", err)
	}
	if len(res.Monitors) != 2 || len(res.Create) != 2 || len(res.Destroy) != 0 {
		t.Fatalf("对账结果不对：monitors %d create %d destroy %d", len(res.Monitors), len(res.Create), len(res.Destroy))
	}
	// 主屏排第 0，左侧副屏排第 1；鼠标 (120,40) 落在主屏。
	if res.Monitors[0].Device != `\\.\DISPLAY1` || res.Monitors[1].Index != 1 || res.CursorMonitor != 0 {
		t.Fatalf("排序或鼠标屏不对：%+v cursor=%d", res.Monitors, res.CursorMonitor)
	}
	if env.platform.grabs != 2 {
		t.Fatalf("应抓两块屏，实际 %d 次", env.platform.grabs)
	}
}

func TestOverlayHandshakeShowsOnlyAfterEveryOverlayPainted(t *testing.T) {
	env := newEnv(t)
	res, err := env.engine.Begin()
	if err != nil {
		t.Fatalf("Begin：%v", err)
	}
	if env.engine.Pump() {
		t.Fatal("页面还没启动，不该判定全部画好")
	}
	byName := env.attachAll(res)
	if len(byName) != 2 || len(env.emitted) != 0 {
		t.Fatalf("未启动的页面不该收到帧：windows %d emitted %d", len(byName), len(env.emitted))
	}

	name, show, err := env.engine.Progress(withName("capture"), StageBooted)
	if err != nil || name != "capture" || show {
		t.Fatalf("booted = %q show %v err %v", name, show, err)
	}
	if len(env.emitted) != 1 || env.emitted[0].Target != "capture" {
		t.Fatalf("启动后应只给自己的页投帧：%+v", env.emitted)
	}
	if _, show, _ := env.engine.Progress(withName("capture"), StagePainted); show {
		t.Fatal("另一扇窗还没画好，不该显示")
	}
	if env.ready != 0 {
		t.Fatalf("还有窗没画好就通知了根壳显示 %d 次", env.ready)
	}
	env.bootAll(t, "capture-2")
	if _, show, _ := env.engine.Progress(withName("capture-2"), StagePainted); !show {
		t.Fatal("两扇都画好后应返回 show=true")
	}
	if env.ready != 1 {
		t.Fatalf("全部画好应通知根壳恰好一次，实际 %d 次", env.ready)
	}
	// 同一扇窗重复回报 painted 不会二次触发。
	if _, show, _ := env.engine.Progress(withName("capture-2"), StagePainted); !show {
		t.Fatal("重复 painted 应保持 show=true")
	}
	if env.ready != 1 {
		t.Fatalf("重复 painted 不该再通知根壳，实际 %d 次", env.ready)
	}
	if infos := env.engine.Overlays(); len(infos) != 2 || !infos[0].Visible || !infos[1].Visible {
		t.Fatalf("显示后两扇都应标记为已显示：%+v", infos)
	}

	// 每扇窗拿到的帧是自己那块屏的：按 URL 取回解码，尺寸 = 该屏、像素填充值 = 10 + 序号。
	if len(env.emitted) != 2 {
		t.Fatalf("应投出两帧，实际 %d", len(env.emitted))
	}
	for i, info := range env.emitted {
		want, ok := byName[info.Target]
		if !ok {
			t.Fatalf("帧 %d 投给了无关窗口：%+v", i, info)
		}
		if info.Width != want.Width || info.Height != want.Height || info.X != want.X || info.Y != want.Y {
			t.Fatalf("帧 %d 的元数据与显示器不符：%+v vs %+v", i, info, want)
		}
		if i > 0 && info.URL == env.emitted[0].URL {
			t.Fatal("两块屏的帧 token 不该相同")
		}
		rec := fetchFrame(t, env.engine, info.URL, http.MethodGet)
		if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("帧路由响应不对：%d %v", rec.Code, rec.Header())
		}
		// PNG 直接交给标准库解码器读回：核对尺寸、压缩有效、纯色填充值来自对应那块屏。
		if rec.Body.Len() >= 66+want.Width*want.Height*4 {
			t.Fatalf("窗口 %s 的 PNG 帧比未压缩 BMP 还大：%d", info.Target, rec.Body.Len())
		}
		img, err := png.Decode(rec.Body)
		if err != nil {
			t.Fatalf("窗口 %s 的帧 PNG 解码失败：%v", info.Target, err)
		}
		if w, h := img.Bounds().Dx(), img.Bounds().Dy(); w != want.Width || h != want.Height {
			t.Fatalf("窗口 %s 的帧尺寸 %dx%d，应为 %dx%d", info.Target, w, h, want.Width, want.Height)
		}
		fill := uint32(10+want.Index) * 257
		for _, pt := range []image.Point{{0, 0}, {want.Width / 2, want.Height / 2}, {want.Width - 1, want.Height - 1}} {
			r, g, b, _ := img.At(pt.X, pt.Y).RGBA()
			if r != fill || g != fill || b != fill {
				t.Fatalf("窗口 %s 的帧像素不对：(%d,%d) RGB=(%d,%d,%d)，应为 %d（可能取到了别的屏的帧）", info.Target, pt.X, pt.Y, r, g, b, fill)
			}
		}
	}
}

func TestFrameRouteIsSessionScoped(t *testing.T) {
	env := newEnv(t)
	res, _ := env.engine.Begin()
	env.attachAll(res)
	env.bootAll(t, "capture")
	url := env.emitted[0].URL

	if rec := fetchFrame(t, env.engine, url, http.MethodPost); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST 应 405，实际 %d", rec.Code)
	}
	if rec := fetchFrame(t, env.engine, FramePrefix+"deadbeef.png", http.MethodGet); rec.Code != http.StatusNotFound {
		t.Fatalf("未知 token 应 404，实际 %d", rec.Code)
	}
	if rec := fetchFrame(t, env.engine, FramePrefix+strings.TrimSuffix(strings.TrimPrefix(url, FramePrefix), ".png"), http.MethodGet); rec.Code != http.StatusTeapot {
		t.Fatalf("不带 .png 的路径不该被帧路由接管，实际 %d", rec.Code)
	}
	if rec := fetchFrame(t, env.engine, "/index.html", http.MethodHead); rec.Code != http.StatusTeapot {
		t.Fatalf("其它路径应交给 next，实际 %d", rec.Code)
	}
	// token 只做整串相等比较：子路径、上级目录、大小写变体都取不到帧。
	token := strings.TrimSuffix(strings.TrimPrefix(url, FramePrefix), ".png")
	for _, bad := range []string{
		FramePrefix + token + "/x.png",
		FramePrefix + "..%2F" + token + ".png",
		FramePrefix + strings.ToUpper(token) + ".png",
		FramePrefix + token + ".PNG",
	} {
		if rec := fetchFrame(t, env.engine, bad, http.MethodGet); rec.Code == http.StatusOK {
			t.Errorf("%q 不该取到帧，实际 %d", bad, rec.Code)
		}
	}
	if rec := fetchFrame(t, env.engine, "/x"+url, http.MethodGet); rec.Code != http.StatusTeapot {
		t.Fatalf("不在前缀位置的路径应交给 next，实际 %d", rec.Code)
	}
	// HEAD 只回头，不回正文；状态码必须显式写——Wails 的资产管线在处理器没写状态时回 501。
	head := newWailsLikeRecorder()
	env.engine.Middleware(http.NotFoundHandler()).ServeHTTP(head, httptest.NewRequest(http.MethodHead, url, nil))
	if head.result() != http.StatusOK || head.body.Len() != 0 {
		t.Fatalf("HEAD 应 200 且无正文，实际 %d / %d 字节", head.result(), head.body.Len())
	}
	if err := env.engine.Dismiss(); err != nil {
		t.Fatal(err)
	}
	if rec := fetchFrame(t, env.engine, url, http.MethodGet); rec.Code != http.StatusNotFound {
		t.Fatalf("会话收起后 token 应失效，实际 %d", rec.Code)
	}
}

// grabCount 是历次 Grab 收到的缓冲总数。
func (f *fakePlatform) grabBuffers() map[string][][]byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string][][]byte{}
	for device, bufs := range f.bufByDevice {
		out[device] = append([][]byte(nil), bufs...)
	}
	return out
}

func TestCaptureStandby(t *testing.T) {
	env := newEnv(t)
	e := env.engine
	plan, err := e.StandbyPlan(true)
	if err != nil || plan.SessionID != "" || len(plan.Create) != 2 || len(plan.Destroy) != 0 {
		t.Fatalf("预建清单 %+v, %v", plan, err)
	}
	env.attachAll(plan)
	env.bootAll(t, "capture", "capture-2")
	if !e.Idle() || env.platform.grabs != 0 || len(e.buffers) != 0 || len(env.emitted) != 0 || env.ready != 0 {
		t.Fatal("预建空白窗口不能抓屏、分配像素、投帧或显示")
	}
	res, err := e.Begin()
	if err != nil || len(res.Create) != 0 || len(res.Destroy) != 0 {
		t.Fatalf("正式截图应复用预热窗口: %+v, %v", res, err)
	}
	e.Pump()
	if len(env.emitted) != 2 || env.ready != 0 {
		t.Fatal("应直接投帧，待各屏 painted 再显示")
	}
	if _, err := e.StandbyPlan(false); !errors.Is(err, ErrBusy) || len(e.buffers) != 2 {
		t.Fatal("正在截图时不能回收窗口或缓冲")
	}
	if err := e.Dismiss(); err != nil {
		t.Fatal(err)
	}
	if len(env.owners) != 1 || !env.owners[0].Ended || env.owners[0].SessionID != res.SessionID {
		t.Fatalf("会话结束应让全部页面释放这一轮的图像: %+v", env.owners)
	}
	plan, err = e.StandbyPlan(true)
	if err != nil || len(plan.Create)+len(plan.Destroy)+len(e.buffers) != 0 || env.platform.grabs != 2 {
		t.Fatalf("空闲只释放像素缓冲: %+v, %v", plan, err)
	}
	env.platform.monitors = twoMonitors[1:]
	plan, err = e.StandbyPlan(true)
	if err != nil || len(plan.Create) != 0 || !reflect.DeepEqual(plan.Destroy, []string{"capture-2"}) {
		t.Fatalf("拔掉副屏应关闭对应窗口: %+v, %v", plan, err)
	}
	e.Detach("capture-2")
	plan, err = e.StandbyPlan(false)
	if err != nil || len(plan.Create) != 0 || !reflect.DeepEqual(plan.Destroy, []string{"capture"}) {
		t.Fatalf("热键失效应释放剩下的空白窗口: %+v, %v", plan, err)
	}
}

func TestBeginIsBusyWhileSessionAliveAndReusesBuffers(t *testing.T) {
	env := newEnv(t)
	if _, err := env.engine.Begin(); err != nil {
		t.Fatal(err)
	}
	if _, err := env.engine.Begin(); !errors.Is(err, ErrBusy) {
		t.Fatalf("进行中应 ErrBusy，实际 %v", err)
	}
	if err := env.engine.Dismiss(); err != nil {
		t.Fatal(err)
	}
	if _, err := env.engine.Begin(); err != nil {
		t.Fatalf("收起后应能重新开始：%v", err)
	}
	// 同一块屏的两轮抓帧复用同一块缓冲：热路径上不反复分配几十 MB。
	bufs := env.platform.grabBuffers()
	if len(bufs) != 2 {
		t.Fatalf("应有 2 块屏被抓，实际 %d", len(bufs))
	}
	for device, list := range bufs {
		if len(list) != 2 {
			t.Fatalf("显示器 %s 应被抓 2 次，实际 %d", device, len(list))
		}
		if &list[0][0] != &list[1][0] {
			t.Fatalf("显示器 %s 的帧缓冲没有被复用", device)
		}
	}
}

// 面积闸必须在分配之前：Begin 先求值缓冲再调 Grab，Grab 里的同一道闸拦不住那次 make——
// 显示器热插拔瞬间报出的离谱尺寸会直接申请几十 GB（runtime fatal error，recover 不回来）。
func TestBeginRejectsAbsurdMonitorSizeBeforeAllocating(t *testing.T) {
	env := newEnv(t)
	env.platform.mu.Lock()
	env.platform.monitors = []Monitor{{Device: `\\.\DISPLAY1`, Width: 100000, Height: 100000, Primary: true}}
	env.platform.mu.Unlock()
	if _, err := env.engine.Begin(); err == nil || !strings.Contains(err.Error(), "尺寸无效") {
		t.Fatalf("离谱尺寸应报错，实际 %v", err)
	}
	if env.platform.grabs != 0 || !env.engine.Idle() {
		t.Fatalf("不该走到抓屏，且引擎应回到空闲：grabs %d idle %v", env.platform.grabs, env.engine.Idle())
	}
	env.engine.bufMu.Lock()
	buffers := len(env.engine.buffers)
	env.engine.bufMu.Unlock()
	if buffers != 0 {
		t.Fatalf("不该留下帧缓冲，实际 %d 块", buffers)
	}
}

func TestBeginRejectsFrameThatDisagreesWithMonitor(t *testing.T) {
	env := newEnv(t)
	env.platform.badFrame = true
	if _, err := env.engine.Begin(); err == nil || !strings.Contains(err.Error(), "不一致") {
		t.Fatalf("帧与显示器尺寸不符应报错，实际 %v", err)
	}
	if !env.engine.Idle() {
		t.Fatal("失败后引擎应回到空闲")
	}
}

func TestGrabFailureAbortsSessionAndNextBeginWorks(t *testing.T) {
	env := newEnv(t)
	env.platform.grabErr = errors.New("安全桌面")
	if _, err := env.engine.Begin(); err == nil || !strings.Contains(err.Error(), "安全桌面") {
		t.Fatalf("抓屏失败应报错，实际 %v", err)
	}
	if !env.engine.Idle() {
		t.Fatal("失败后引擎应回到空闲")
	}
	if _, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "copy", ""); !errors.Is(err, ErrNoSession) {
		t.Fatalf("没有会话时 Finish 应 ErrNoSession，实际 %v", err)
	}
	env.platform.grabErr = nil
	if _, err := env.engine.Begin(); err != nil {
		t.Fatalf("恢复后应能截图：%v", err)
	}
}

func TestReconcileCreatesAndDestroysOverlays(t *testing.T) {
	env := newEnv(t)
	first, _ := env.engine.Begin()
	env.attachAll(first)
	if err := env.engine.Dismiss(); err != nil {
		t.Fatal(err)
	}
	// 拔掉副屏：它的遮罩窗要销毁，主屏的保留。
	env.platform.mu.Lock()
	env.platform.monitors = env.platform.monitors[1:]
	env.platform.mu.Unlock()
	second, err := env.engine.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Create) != 0 || len(second.Destroy) != 1 {
		t.Fatalf("拔屏后应销毁 1 扇、新建 0 扇，实际 create %d destroy %d", len(second.Create), len(second.Destroy))
	}
	env.engine.Detach(second.Destroy[0])
	if err := env.engine.Dismiss(); err != nil {
		t.Fatal(err)
	}
	// 再插回来：只给新屏建窗。
	env.platform.mu.Lock()
	env.platform.monitors = append([]Monitor(nil), twoMonitors...)
	env.platform.mu.Unlock()
	third, err := env.engine.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if len(third.Create) != 1 || third.Create[0].Device != `\\.\DISPLAY2` || len(third.Destroy) != 0 {
		t.Fatalf("插屏后应只给副屏建窗：%+v destroy %v", third.Create, third.Destroy)
	}
	// 会话进度随每轮重置：上一轮的「已投递 / 已画好」不带到下一轮。
	infos := env.engine.Overlays()
	if len(infos) != 1 || infos[0].Visible {
		t.Fatalf("新一轮开始时不应沿用上一轮的上屏状态：%+v", infos)
	}
}

func TestFinishCopyThenBlocksUntilDismissed(t *testing.T) {
	env := newEnv(t)
	res, _ := env.engine.Begin()
	env.attachAll(res)
	if got := env.engine.RegionAt(5, 5); got.Found || env.platform.regionOK {
		t.Fatalf("平台未命中时 Found 应为假：%+v", got)
	}
	env.platform.region, env.platform.regionOK = Rect{X: -800, Y: 0, Width: 800, Height: 600}, true
	if got := env.engine.RegionAt(-5, 5); !got.Found || got.X != -800 || got.Width != 800 {
		t.Fatalf("区域识别应原样给出虚拟桌面坐标：%+v", got)
	}
	out, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "copy", "")
	if err != nil {
		t.Fatalf("Finish copy：%v", err)
	}
	if !out.OK || !out.Copied || out.Canceled || len(env.clip) != 1 || !bytes.HasPrefix(env.clip[0], []byte("\x89PNG")) {
		t.Fatalf("复制结果不对：%+v clip %d", out, len(env.clip))
	}
	if _, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "copy", ""); err == nil {
		t.Fatal("完成后重复 Finish 应报错")
	}
	if env.ended != 0 {
		t.Fatalf("Finish 不该收起遮罩（页面要先显示结果），SessionEnded 被调了 %d 次", env.ended)
	}
	if err := env.service.ScreenCaptureDismiss(); err != nil {
		t.Fatal(err)
	}
	if env.ended != 1 || !env.engine.Idle() {
		t.Fatalf("Dismiss 应通知根壳一次并回到空闲：ended %d idle %v", env.ended, env.engine.Idle())
	}
	// 重复 Dismiss 是幂等的收口：没有会话也照样通知根壳（万一遮罩在没有会话时露着，页面的
	// Esc 靠它把窗口藏回去），引擎保持空闲。
	if err := env.service.ScreenCaptureDismiss(); err != nil || env.ended != 2 || !env.engine.Idle() {
		t.Fatalf("重复 Dismiss 应再次通知根壳并保持空闲：%v ended %d", err, env.ended)
	}
	if got := env.engine.RegionAt(-5, 5); got.Found {
		t.Fatal("空闲时区域识别应恒为未命中")
	}
}

// 页面在一轮截图进行中重新启动（渲染进程崩溃后恢复）：引擎必须重投帧，否则新页面拿不到帧、
// Esc 全被「没有帧」挡住，而窗口已经显示着——一扇收不掉的置顶全屏遮罩。
func TestRebootMidSessionRedeliversFrame(t *testing.T) {
	env := newEnv(t)
	res, _ := env.engine.Begin()
	env.attachAll(res)
	env.bootAll(t, "capture", "capture-2")
	for _, name := range []string{"capture", "capture-2"} {
		env.engine.Progress(withName(name), StagePainted)
	}
	if env.ready != 1 || len(env.emitted) != 2 {
		t.Fatalf("前置：应已投 2 帧并通知显示 1 次，实际 emitted %d ready %d", len(env.emitted), env.ready)
	}
	if _, show, err := env.engine.Progress(withName("capture"), StageBooted); err != nil || !show {
		t.Fatalf("重启后的 booted：show %v err %v（会话仍在进行，应保持 show=true）", show, err)
	}
	if len(env.emitted) != 3 || env.emitted[2].Target != "capture" || env.emitted[2].URL != env.emitted[0].URL {
		t.Fatalf("重启后应把本轮的帧再投一次给同一扇窗： %+v", env.emitted)
	}
	env.engine.Progress(withName("capture"), StagePainted)
	if env.ready != 1 {
		t.Fatalf("重画好不该再通知一次显示，实际 %d 次", env.ready)
	}
}

// 花名册要与本轮的帧一一对应：某块屏的窗口没建成时其余屏也不能先冻结显示。
func TestNotShownUntilEveryMonitorHasAPaintedOverlay(t *testing.T) {
	env := newEnv(t)
	res, _ := env.engine.Begin()
	primary, other := res.Monitors[0], res.Monitors[1]
	env.engine.Attach("capture", primary.Device, primary)
	env.bootAll(t, "capture")
	if _, show, _ := env.engine.Progress(withName("capture"), StagePainted); show || env.ready != 0 {
		t.Fatalf("副屏还没有遮罩窗，主屏不该先显示：show %v ready %d", show, env.ready)
	}
	env.engine.Attach("capture-2", other.Device, other)
	env.bootAll(t, "capture-2")
	if _, show, _ := env.engine.Progress(withName("capture-2"), StagePainted); !show || env.ready != 1 {
		t.Fatalf("两块屏都画好后才统一显示：show %v ready %d", show, env.ready)
	}
}

// Finish 成功后页面应该来收起（它会先让提示停留片刻）。页面在这期间崩溃 / 重载就来不了了，
// 会话会一直挂着、热键从此只报 ErrBusy——宽限一到由引擎兜底收起。
func TestFinishGraceDismissesWhenPageNeverDoes(t *testing.T) {
	env := newEnv(t)
	env.engine.finishGrace = 20 * time.Millisecond
	res, _ := env.engine.Begin()
	env.attachAll(res)
	ended := make(chan struct{}, 4)
	orig := env.engine.deps.SessionEnded
	env.engine.deps.SessionEnded = func() { orig(); ended <- struct{}{} }
	if out, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "copy", ""); err != nil || !out.OK {
		t.Fatalf("Finish：%+v %v", out, err)
	}
	select {
	case <-ended:
	case <-time.After(2 * time.Second):
		t.Fatal("页面没来收起时，宽限到点引擎应兜底收起")
	}
	if !env.engine.Idle() {
		t.Fatal("兜底收起后引擎应回到空闲")
	}
}

func TestFinishGraceDoesNotFireWhenPageDismissed(t *testing.T) {
	env := newEnv(t)
	env.engine.finishGrace = 20 * time.Millisecond
	res, _ := env.engine.Begin()
	env.attachAll(res)
	if out, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "copy", ""); err != nil || !out.OK {
		t.Fatalf("Finish：%+v %v", out, err)
	}
	if err := env.service.ScreenCaptureDismiss(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(3 * env.engine.finishGrace)
	if env.ended != 1 {
		t.Fatalf("页面已收起时宽限兜底不该再通知，实际 ended %d", env.ended)
	}
}

// CaptureFrameInfo 的 json 形状是前端 capture-frame.ts 的 CaptureFramePayload 逐字段对应的契约；
// 两侧没有共享的类型，拼错标签只有运行时才暴露——这里把键名钉死。
func TestCaptureFrameInfoJSONShape(t *testing.T) {
	raw, err := json.Marshal(CaptureFrameInfo{SessionID: "s", Target: "capture", URL: "/__capture/ab.png", X: -1, Y: 2, Width: 3, Height: 4, Scale: 1.5})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if want := []string{"height", "scale", "sessionId", "target", "url", "width", "x", "y"}; !reflect.DeepEqual(keys, want) {
		t.Fatalf("帧元数据的键 %v，应为 %v（前端契约在 frontend/src/capture/capture-frame.ts）", keys, want)
	}
}

func TestFinishSave(t *testing.T) {
	t.Run("对话框取消后可以重来", func(t *testing.T) {
		env := newEnv(t)
		res, _ := env.engine.Begin()
		env.attachAll(res)
		env.dialog = func(_ context.Context, name string) (string, error) {
			if !strings.HasSuffix(name, ".png") || !strings.Contains(name, "截图") {
				t.Errorf("默认文件名不对：%q", name)
			}
			return "", nil // 用户取消
		}
		for _, action := range []string{"save-as", "save"} {
			out, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), action, "")
			if err != nil || !out.Canceled || out.OK {
				t.Fatalf("%s 取消后结果不对：%+v err %v", action, out, err)
			}
		}
		if out, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "copy", ""); err != nil || !out.OK {
			t.Fatalf("取消后应能改为复制：%+v %v", out, err)
		}
	})
	t.Run("另存为的默认文件名沿用页面的提示名", func(t *testing.T) {
		env := newEnv(t)
		res, _ := env.engine.Begin()
		env.attachAll(res)
		env.dialog = func(_ context.Context, name string) (string, error) {
			if name != "截图 2026-12-20 153000 800×600.png" {
				t.Errorf("另存为的默认文件名应与快速保存同一口径，实际 %q", name)
			}
			return filepath.Join(t.TempDir(), "shot.png"), nil
		}
		out, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "save-as", "截图 2026-12-20 153000 800×600")
		if err != nil || !out.OK || out.Canceled {
			t.Fatalf("另存为：%+v %v", out, err)
		}
	})
	t.Run("快速保存目录直接落盘且重名加序号", func(t *testing.T) {
		env := newEnv(t)
		dir := t.TempDir()
		env.settings = Settings{Enabled: true, Hotkey: DefaultHotkey, SaveDir: dir, CopyOnSave: true}
		for i := 0; i < 2; i++ {
			if _, err := env.engine.Begin(); err != nil {
				t.Fatal(err)
			}
			env.attachAll(CaptureBegin{})
			out, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "save", `a/b:c*截图?.png`)
			if err != nil {
				t.Fatalf("第 %d 次保存：%v", i+1, err)
			}
			if !out.OK || !out.Copied || out.Canceled {
				t.Fatalf("保存结果不对：%+v", out)
			}
			if i == 0 && filepath.Base(out.Path) != "abc截图.png" {
				t.Fatalf("提示名应被清洗成安全文件名：%q", out.Path)
			}
			if i == 1 && filepath.Base(out.Path) != "abc截图 (2).png" {
				t.Fatalf("重名应加 (2)：%q", out.Path)
			}
			if data, err := os.ReadFile(out.Path); err != nil || !bytes.HasPrefix(data, []byte("\x89PNG")) {
				t.Fatalf("文件内容不是 PNG：err %v", err)
			}
			if err := env.service.ScreenCaptureDismiss(); err != nil {
				t.Fatal(err)
			}
		}
	})
	t.Run("非法输入不落盘", func(t *testing.T) {
		env := newEnv(t)
		res, _ := env.engine.Begin()
		env.attachAll(res)
		for _, tc := range []struct{ dataURL, action string }{
			{"data:image/png;base64,AAAA", "copy"}, // 不是 PNG
			{"", "copy"},                           // 不是 data URL
			{tinyPNG(t), "pin"},                    // P0 没有的动作
		} {
			if _, err := env.service.ScreenCaptureFinish(withName("capture"), tc.dataURL, tc.action, ""); err == nil {
				t.Errorf("action %q dataURL %.20q 应报错", tc.action, tc.dataURL)
			}
		}
		if len(env.clip) != 0 {
			t.Fatal("失败的 Finish 不该写剪贴板")
		}
		if out, err := env.service.ScreenCaptureFinish(withName("capture"), tinyPNG(t), "copy", ""); err != nil || !out.OK {
			t.Fatalf("失败后应能重试：%+v %v", out, err)
		}
	})
}

func TestProgressRejectsStrangersAndLatePainted(t *testing.T) {
	env := newEnv(t)
	if _, _, err := env.engine.Progress(withName("main"), StageBooted); err == nil {
		t.Fatal("非遮罩窗不该被登记")
	}
	if _, _, err := env.engine.Progress(withName(""), StageBooted); err == nil {
		t.Fatal("拿不到调用方窗口应报错")
	}
	res, _ := env.engine.Begin()
	env.attachAll(res)
	if _, _, err := env.engine.Progress(withName("capture"), "finished"); err == nil {
		t.Fatal("未知阶段应报错")
	}
	// 帧还没投就回报 painted：忽略，不记上屏。
	if _, show, err := env.engine.Progress(withName("capture"), StagePainted); err != nil || show {
		t.Fatalf("提前的 painted 应被忽略：show %v err %v", show, err)
	}
	if infos := env.engine.Overlays(); len(infos) != 2 || infos[0].Visible {
		t.Fatalf("提前的 painted 不该记成已上屏：%+v", infos)
	}
}

func TestProgressSessionScopedPaintedAndFailed(t *testing.T) {
	t.Run("迟到的上一轮 painted 不误标新一轮", func(t *testing.T) {
		env := newEnv(t)
		first, err := env.engine.Begin()
		if err != nil {
			t.Fatal(err)
		}
		env.attachAll(first)
		env.bootAll(t, "capture", "capture-2")
		_ = env.engine.Dismiss()

		second, err := env.engine.Begin()
		if err != nil {
			t.Fatal(err)
		}
		if second.SessionID == first.SessionID {
			t.Fatal("两轮会话 id 不应相同")
		}
		env.bootAll(t, "capture", "capture-2")
		// 上一轮迟到的 painted（带旧 sessionId）：本轮帧虽投递过，也不该被记成已画好。
		if _, show, err := env.engine.Progress(withName("capture"), PaintStage(first.SessionID)); err != nil || show {
			t.Fatalf("旧会话 painted 不应触发显示：show %v err %v", show, err)
		}
		if _, show, _ := env.engine.Progress(withName("capture"), PaintStage(second.SessionID)); show {
			t.Fatal("只有主屏画好，另一块屏没画，不该显示")
		}
		// 旧会话的 failed 也不能杀掉当前这一轮。
		if _, _, err := env.engine.Progress(withName("capture"), FailStage(first.SessionID)); err != nil {
			t.Fatal(err)
		}
		if env.engine.Idle() || env.ended != 1 || len(env.failed) != 0 {
			t.Fatalf("旧会话 failed 误伤了新一轮：idle %v ended %d failed %d", env.engine.Idle(), env.ended, len(env.failed))
		}
		if _, show, _ := env.engine.Progress(withName("capture-2"), PaintStage(second.SessionID)); !show {
			t.Fatal("本轮两扇都报当前会话的 painted 后应统一显示")
		}
	})

	t.Run("当前轮 failed 立即清会话并只通知一次", func(t *testing.T) {
		env := newEnv(t)
		res, err := env.engine.Begin()
		if err != nil {
			t.Fatal(err)
		}
		env.attachAll(res)
		env.bootAll(t, "capture")
		endedBefore := env.ended
		name, show, err := env.engine.Progress(withName("capture"), FailStage(res.SessionID))
		if err != nil || name != "capture" || show {
			t.Fatalf("failed = %q show %v err %v", name, show, err)
		}
		if !env.engine.Idle() || env.ended != endedBefore+1 || len(env.failed) != 1 {
			t.Fatalf("failed 后应收尾：idle %v ended %d failed %d", env.engine.Idle(), env.ended, len(env.failed))
		}
		// 另一扇窗或本扇窗重发 failed：幂等，不再重复通知、不重复弹系统通知。
		_, _, _ = env.engine.Progress(withName("capture-2"), FailStage(res.SessionID))
		_, _, _ = env.engine.Progress(withName("capture"), StageFailed) // 裸 failed 在无会话时同样幂等
		if env.ended != endedBefore+1 || len(env.failed) != 1 {
			t.Fatalf("重复 failed 不应重复收尾：ended %d failed %d", env.ended, len(env.failed))
		}
		if _, err := env.engine.Begin(); err != nil {
			t.Fatalf("failed 收尾后热键应立即可再触发，不该被残留会话卡住：%v", err)
		}
	})
}

func TestUnsupportedPlatformFailsClosed(t *testing.T) {
	env := newEnv(t)
	svc, eng := New(Deps{
		Logf: func(string, string, ...any) {}, Platform: nil,
		CallerName: func(context.Context) string { return "x" }, EmitFrame: func(string, CaptureFrameInfo) {},
		EmitOwner:    func(CaptureOwnerInfo) {},
		LoadSettings: func() Settings { return DefaultSettings() }, ClipboardWriteImage: func([]byte) error { return nil },
		SaveDialog: func(context.Context, string) (string, error) { return "", nil }, SessionEnded: func() {},
		OverlaysReady: func() {},
	})
	env.service, env.engine = svc, eng
	if _, err := eng.Begin(); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("不支持的平台应 ErrUnsupported，实际 %v", err)
	}
	if eng.Enabled() {
		t.Fatal("不支持的平台不该注册热键")
	}
	view, err := svc.GetScreenCaptureSettings()
	if err != nil || view.Supported || view.DefaultSaveDir != "" {
		t.Fatalf("设置回显应标明不支持：%+v %v", view, err)
	}
	if got, err := svc.ScreenCaptureRegionAt(1, 1); err != nil || got.Found {
		t.Fatalf("区域识别应恒未命中：%+v %v", got, err)
	}
}

func TestSettingsViewReportsHotkeyState(t *testing.T) {
	env := newEnv(t)
	env.settings = Settings{Enabled: true, Hotkey: "Ctrl+Alt+Q", SaveDir: `D:\shots`, CopyOnSave: true, IncludeCursor: true}
	view, err := env.service.GetScreenCaptureSettings()
	if err != nil {
		t.Fatal(err)
	}
	if !view.Supported || !view.Enabled || view.Hotkey != "Ctrl+Alt+Q" || !view.HotkeyRegistered ||
		view.SaveDir != `D:\shots` || !view.CopyOnSave || view.DefaultSaveDir == "" ||
		!view.IncludeCursor || view.RememberSelection || view.OcrBackend != "" {
		t.Fatalf("设置回显不对：%+v", view)
	}
}

// TestSaveOptions 校验 → 落盘 → 以重新读到的为准返回视图；校验不过不落盘；没注入保存通道报不支持。
func TestSaveOptions(t *testing.T) {
	env := newEnv(t)
	var saved []SaveOptions
	var hostErr error
	env.engine.deps.SaveSettings = func(opts SaveOptions) error {
		saved = append(saved, opts)
		if hostErr != nil {
			return hostErr // 写盘失败：读到的设置原样不变
		}
		// 宿主落盘后再读一遍：视图以读到的为准，这里顺手模拟「宿主把目录归一了一次」。
		env.settings.SaveDir = opts.SaveDir
		env.settings.CopyOnSave = opts.CopyOnSave
		env.settings.IncludeCursor = opts.IncludeCursor
		env.settings.RememberSelection = opts.RememberSelection
		env.settings.OCRChoice = opts.OCRChoice
		return nil
	}
	view, err := env.engine.SaveOptions(SaveOptions{SaveDir: ` D:\shots `, CopyOnSave: true, RememberSelection: true, OCRChoice: " backend-2 "})
	if err != nil {
		t.Fatal(err)
	}
	if len(saved) != 1 || saved[0] != (SaveOptions{SaveDir: `D:\shots`, CopyOnSave: true, RememberSelection: true, OCRChoice: "backend-2"}) {
		t.Fatalf("交给宿主的取值应已归一：%+v", saved)
	}
	if view.SaveDir != `D:\shots` || !view.CopyOnSave || view.IncludeCursor || !view.RememberSelection {
		t.Fatalf("返回的视图应以重新读到的为准：%+v", view)
	}
	if env.settings.OCRChoice != "backend-2" {
		t.Fatalf("文字识别的后端名应落进设置：%q", env.settings.OCRChoice)
	}
	// 校验不过：不碰宿主。
	if _, err := env.engine.SaveOptions(SaveOptions{SaveDir: `relative\dir`}); !errors.Is(err, ErrSaveDirRelative) {
		t.Fatalf("相对路径应报 ErrSaveDirRelative，got %v", err)
	}
	if _, err := env.engine.SaveOptions(SaveOptions{OCRChoice: "bad\x00name"}); err == nil {
		t.Fatal("文字识别的后端名带控制字符应被拒绝")
	}
	if _, err := env.engine.SaveOptions(SaveOptions{OCRChoice: strings.Repeat("a", ocrChoiceMax+1)}); err == nil {
		t.Fatal("文字识别的后端名超长应被拒绝")
	}
	if len(saved) != 1 {
		t.Fatalf("校验不过不该落盘：saved = %+v", saved)
	}
	// 宿主写盘失败：错误原样回去，设置不变。
	hostErr = errors.New("config.json 被占用")
	if _, err := env.engine.SaveOptions(SaveOptions{SaveDir: `D:\other`}); err == nil || !strings.Contains(err.Error(), "被占用") {
		t.Fatalf("宿主失败应报出来，got %v", err)
	}
	if env.settings.SaveDir != `D:\shots` {
		t.Fatalf("失败后设置不该变：%+v", env.settings)
	}
	// 绑定面：没注入保存通道（newEnv 默认没给）报不支持。
	bare := newEnv(t)
	if _, err := bare.service.SaveScreenCaptureSettings("", false, false, true, "backend-1"); !errors.Is(err, ErrSaveUnsupported) {
		t.Fatalf("没注入保存通道应报 ErrSaveUnsupported，got %v", err)
	}
}

func TestNewRequiresEveryDependency(t *testing.T) {
	full := Deps{
		Logf: func(string, string, ...any) {}, CallerName: func(context.Context) string { return "" },
		EmitFrame: func(string, CaptureFrameInfo) {}, EmitOwner: func(CaptureOwnerInfo) {},
		LoadSettings:        func() Settings { return Settings{} },
		ClipboardWriteImage: func([]byte) error { return nil },
		SaveDialog:          func(context.Context, string) (string, error) { return "", nil },
		SessionEnded:        func() {},
		OverlaysReady:       func() {},
	}
	New(full) // 齐全时不 panic
	for _, missing := range []string{"Logf", "CallerName", "EmitFrame", "EmitOwner", "LoadSettings", "ClipboardWriteImage", "SaveDialog", "SessionEnded", "OverlaysReady"} {
		deps := full
		switch missing {
		case "Logf":
			deps.Logf = nil
		case "CallerName":
			deps.CallerName = nil
		case "EmitFrame":
			deps.EmitFrame = nil
		case "EmitOwner":
			deps.EmitOwner = nil
		case "LoadSettings":
			deps.LoadSettings = nil
		case "ClipboardWriteImage":
			deps.ClipboardWriteImage = nil
		case "SaveDialog":
			deps.SaveDialog = nil
		case "SessionEnded":
			deps.SessionEnded = nil
		case "OverlaysReady":
			deps.OverlaysReady = nil
		}
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("缺 %s 时 New 应 panic", missing)
				}
			}()
			New(deps)
		}()
	}
}

// 迟启动的遮罩页：这一轮已经有人持有选区之后才回报 booted。它没听过之前那次持有者广播，引擎要在它 booted 时
// 把当前持有者再广播一遍——否则它加载完帧会以为各屏都能起手，直到按下才发现别的屏持有。没人持有时报空持有者。
func TestLateBootedOverlayHearsCurrentOwner(t *testing.T) {
	env := newEnv(t)
	res, err := env.engine.Begin()
	if err != nil {
		t.Fatal(err)
	}
	env.attachAll(res)
	env.bootAll(t, "capture")
	if len(env.owners) != 1 || env.owners[0].Owner != "" || env.owners[0].SessionID != res.SessionID {
		t.Fatalf("第一扇 booted 时没人持有，应广播一条空持有者：%+v", env.owners)
	}
	if owner, err := env.engine.Claim(withName("capture")); err != nil || owner != "capture" {
		t.Fatalf("认领失败：owner=%q err=%v", owner, err)
	}
	if len(env.owners) != 2 {
		t.Fatalf("认领后应共两条广播：%+v", env.owners)
	}
	// 第二块屏的页面现在才启动：之前的认领广播它没收到。
	env.bootAll(t, "capture-2")
	if len(env.owners) != 3 || env.owners[2].Owner != "capture" || env.owners[2].SessionID != res.SessionID {
		t.Fatalf("迟启动的遮罩页 booted 时应补一条当前持有者的广播：%+v", env.owners)
	}
	// 释放之后又有一扇重启：广播的该是空持有者。
	if err := env.engine.Release(withName("capture")); err != nil {
		t.Fatal(err)
	}
	if _, show, err := env.engine.Progress(withName("capture"), StageBooted); err != nil || show {
		t.Fatalf("booted(capture) = show %v, err %v", show, err)
	}
	if last := env.owners[len(env.owners)-1]; last.Owner != "" || last.SessionID != res.SessionID {
		t.Fatalf("没人持有时应广播空持有者：%+v", last)
	}
}

// 选区持有权：全局只允许一个选区，先起手屏锁定；另一屏认领拿回原持有者、不抢占；
// 只有持有者释放才会广播空持有者；下一轮从零开始。
func TestSelectionOwnerFirstClaimWinsUntilReleased(t *testing.T) {
	env := newEnv(t)
	if _, err := env.engine.Claim(withName("capture")); !errors.Is(err, ErrNoSession) {
		t.Fatalf("没有会话时认领应 ErrNoSession，实际 %v", err)
	}
	res, err := env.engine.Begin()
	if err != nil {
		t.Fatal(err)
	}
	env.attachAll(res)
	if _, err := env.engine.Claim(withName("stranger")); err == nil {
		t.Fatal("不是遮罩窗的调用方不能认领")
	}

	owner, err := env.engine.Claim(withName("capture-2"))
	if err != nil || owner != "capture-2" {
		t.Fatalf("先起手屏应认领成功：owner=%q err=%v", owner, err)
	}
	if len(env.owners) != 1 || env.owners[0].Owner != "capture-2" || env.owners[0].SessionID != res.SessionID {
		t.Fatalf("认领成功应广播一次持有者：%+v", env.owners)
	}

	owner, err = env.engine.Claim(withName("capture"))
	if err != nil || owner != "capture-2" {
		t.Fatalf("后认领的屏应拿回当前持有者：owner=%q err=%v", owner, err)
	}
	if len(env.owners) != 1 {
		t.Fatalf("没抢到不应再广播：%+v", env.owners)
	}

	if err := env.engine.Release(withName("capture")); err != nil {
		t.Fatal(err)
	}
	if len(env.owners) != 1 {
		t.Fatalf("非持有者释放应无操作：%+v", env.owners)
	}

	if err := env.engine.Release(withName("capture-2")); err != nil {
		t.Fatal(err)
	}
	if len(env.owners) != 2 || env.owners[1].Owner != "" || env.owners[1].SessionID != res.SessionID {
		t.Fatalf("持有者释放应广播空持有者：%+v", env.owners)
	}
	if owner, err := env.engine.Claim(withName("capture")); err != nil || owner != "capture" {
		t.Fatalf("释放后另一屏应能认领：owner=%q err=%v", owner, err)
	}

	_ = env.engine.Dismiss()
	if err := env.engine.Release(withName("capture")); err != nil {
		t.Fatalf("会话已结束时释放应无操作：%v", err)
	}
	if _, err := env.engine.Begin(); err != nil {
		t.Fatal(err)
	}
	if owner, err := env.engine.Claim(withName("capture-2")); err != nil || owner != "capture-2" {
		t.Fatalf("新一轮的持有者应从零开始：owner=%q err=%v", owner, err)
	}
}
