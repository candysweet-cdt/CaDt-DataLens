//go:build windows

package browser

// 隐藏式只读浏览器的 Windows 集成测试：真实 WebView2 + 真实回环代理，回归钉口径对齐
// git_cancel_windows_test.go（超时必须真的回收、进程数必须归零、对照进程必须存活）。
//
// 会拉起浏览器进程，默认跳过，显式运行：
//
//	go test -v -run 'TestHiddenWin' -timeout 600s ./internal/browser
//
// 全部用 t.TempDir()：profile 落在临时目录，不碰真实应用数据目录；宿主窗口摆在屏外，桌面上看不到。

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"datalens/internal/netguard"
	"datalens/internal/winutil"

	"golang.org/x/sys/windows"
)

type hiddenTestEnv struct {
	t    *testing.T
	h    *Host
	root string
	hwnd uintptr
	mu   sync.Mutex
	logs []string
}

var (
	procHiddenTestGetWindowRect  = browserUser32.NewProc("GetWindowRect")
	procHiddenTestClientToScreen = browserUser32.NewProc("ClientToScreen")
)

const hiddenTestWMQuit = 0x8012 // WM_APP + 0x12：测试宿主窗口线程的退出消息

// hiddenTestOffscreen 是测试宿主窗口的屏外坐标（用变量：常量在 uint32(x) 里仍是常量表达式，编译期溢出）。
var hiddenTestOffscreen int32 = -20000

// hiddenTestWindow 在一条带消息循环的专职线程上建屏外工具窗口（不进任务栏）。
// 窗口必须由持续泵消息的线程持有——与生产一致，否则 WebView2 给控件 SetParent 时无人应答。
func hiddenTestWindow(t *testing.T) uintptr {
	t.Helper()
	ready := make(chan uintptr, 1)
	go func() {
		runtime.LockOSThread()
		clsPtr, _ := syscall.UTF16PtrFromString(fmt.Sprintf("CaDtHiddenTestWnd_%d_%d", os.Getpid(), time.Now().UnixNano()))
		hinst, _, _ := procBrowserGetModuleHandle.Call(0)
		var wc struct {
			cbSize, style               uint32
			lpfnWndProc                 uintptr
			cbClsExtra, cbWndExtra      int32
			hInstance, hIcon, hCursor   uintptr
			hbrBackground, lpszMenuName uintptr
			lpszClassName, hIconSm      uintptr
		}
		wc.cbSize = uint32(unsafe.Sizeof(wc))
		wc.lpfnWndProc = procBrowserDefWindowProcW.Addr()
		wc.hInstance = hinst
		wc.lpszClassName = uintptr(unsafe.Pointer(clsPtr))
		if r, _, _ := procBrowserRegisterClassW.Call(uintptr(unsafe.Pointer(&wc))); r == 0 {
			ready <- 0
			return
		}
		hwnd, _, _ := procBrowserCreateWindowEx.Call(
			0x08000080,                                     // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
			uintptr(unsafe.Pointer(clsPtr)), 0, 0x00CF0000, // WS_OVERLAPPEDWINDOW
			uintptr(uint32(hiddenTestOffscreen)), uintptr(uint32(hiddenTestOffscreen)), 900, 700, 0, 0, hinst, 0)
		if hwnd != 0 {
			procBrowserShowWindow.Call(hwnd, 4) // SW_SHOWNOACTIVATE
		}
		ready <- hwnd
		if hwnd == 0 {
			return
		}
		var msg browserMsg
		for {
			procBrowserMsgWaitForMultipleObjects.Call(0, 0, 0, 50, 0x4FF)
			for {
				r, _, _ := procBrowserPeekMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1)
				if r == 0 || int32(r) == -1 {
					break
				}
				if msg.message == hiddenTestWMQuit {
					procBrowserDestroyWindow.Call(hwnd)
					return
				}
				procBrowserTranslateMsg.Call(uintptr(unsafe.Pointer(&msg)))
				procBrowserDispatchMsg.Call(uintptr(unsafe.Pointer(&msg)))
			}
		}
	}()
	hwnd := <-ready
	if hwnd == 0 {
		t.Fatal("创建测试宿主窗口失败")
	}
	t.Cleanup(func() { procBrowserPostMessageW.Call(hwnd, hiddenTestWMQuit, 0, 0) })
	return hwnd
}

// hiddenResetPoolForTest 把名额池清回初始状态（名额池是包级状态，用例之间要隔开）。
func hiddenResetPoolForTest() {
	hiddenMu.Lock()
	hiddenLive = map[string]*hiddenSlot{}
	hiddenHeld = map[*hiddenSlot]struct{}{}
	hiddenReads = map[string][]*hiddenReadToken{}
	hiddenHost = nil
	hiddenFailures = 0
	hiddenCooldownUntil = time.Time{}
	hiddenBreakerUntil = time.Time{}
	hiddenMu.Unlock()
}

// hiddenReleaseAllForTest 同步释放全部名额（含未确认消失的），供用例收尾。
func hiddenReleaseAllForTest(h *Host) {
	hiddenMu.Lock()
	var slots []*hiddenSlot
	for _, s := range hiddenLive {
		slots = append(slots, s)
	}
	for s := range hiddenHeld {
		slots = append(slots, s)
	}
	hiddenMu.Unlock()
	for _, s := range slots {
		h.hiddenReleaseSlot(s, "测试收尾")
	}
	hiddenResetPoolForTest()
}

func newHiddenTestEnv(t *testing.T) *hiddenTestEnv {
	if !testing.Verbose() {
		t.Skip("默认跳过；go test -v -run 'TestHiddenWin' 显式运行（真实 WebView2 + 回环代理）")
	}
	t.Helper()
	hiddenResetPoolForTest()
	env := &hiddenTestEnv{t: t, root: filepath.Join(t.TempDir(), "BrowserSessions")}
	env.hwnd = hiddenTestWindow(t)
	env.h = &Host{deps: Deps{
		Logf: func(level, format string, args ...any) {
			env.mu.Lock()
			env.logs = append(env.logs, fmt.Sprintf("[%s] %s", level, fmt.Sprintf(format, args...)))
			env.mu.Unlock()
		},
		ValidateURL: func(ctx context.Context, raw string) error {
			_, err := netguard.ValidatePublicURL(ctx, raw)
			return err
		},
		NewGuardProxy:         func() (GuardProxy, error) { return netguard.NewProxy(netguard.ProxyOptions{}) },
		CountProfileProcesses: func(dir string) int { return len(winutil.WebView2ProcessesByProfile(dir)) },
		KillProfileProcesses: func(dir string) (int, error) {
			killed, _, err := winutil.TerminateWebView2GroupByProfile(dir)
			return killed, err
		},
		HiddenProfileRoot: env.root,
	}}
	origParent := browserParentHWND
	browserParentHWND = func() uintptr { return env.hwnd }
	t.Cleanup(func() {
		env.t.Logf("---- 运行日志 ----\n%s", strings.Join(env.snapshotLogs(), "\n"))
		hiddenReleaseAllForTest(env.h)
		browserParentHWND = origParent
	})
	return env
}

func (e *hiddenTestEnv) snapshotLogs() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.logs...)
}

func (e *hiddenTestEnv) countLog(substr string) int {
	n := 0
	for _, ln := range e.snapshotLogs() {
		if strings.Contains(ln, substr) {
			n++
		}
	}
	return n
}

func hiddenTestFileURL(t *testing.T, dir, name, body string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return "file:///" + strings.ReplaceAll(filepath.ToSlash(path), " ", "%20")
}

func hiddenTestInstance(session string) *hiddenInstance {
	hiddenMu.Lock()
	slot := hiddenLive[session]
	hiddenMu.Unlock()
	if slot == nil {
		return nil
	}
	slot.mu.Lock()
	defer slot.mu.Unlock()
	return slot.inst
}

func hiddenTestWait(t *testing.T, limit time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("等待超时：%s", what)
}

func hiddenTestSessionGone(session string) bool {
	hiddenMu.Lock()
	defer hiddenMu.Unlock()
	if hiddenLive[session] != nil {
		return false
	}
	for s := range hiddenHeld {
		if s.session == session {
			return false
		}
	}
	return true
}

// hiddenTestAssertStowed 断言控件「收起」：不可见，且矩形整体落在宿主客户区左侧之外（屏上没有它的像素）。
func hiddenTestAssertStowed(t *testing.T, env *hiddenTestEnv, inst *hiddenInstance) {
	t.Helper()
	if inst.hwndCtl == 0 {
		t.Fatal("没有记录到控件窗口")
	}
	var rect struct{ left, top, right, bottom int32 }
	if r, _, _ := procHiddenTestGetWindowRect.Call(inst.hwndCtl, uintptr(unsafe.Pointer(&rect))); r == 0 {
		t.Fatal("GetWindowRect 失败")
	}
	var origin struct{ x, y int32 }
	procHiddenTestClientToScreen.Call(env.hwnd, uintptr(unsafe.Pointer(&origin)))
	if rect.right > origin.x {
		t.Fatalf("控件矩形右边界 %d 进入了宿主客户区（客户区左上角屏幕坐标 %d,%d）", rect.right, origin.x, origin.y)
	}
	if vis, _, _ := procBrowserIsWindowVisible.Call(inst.hwndCtl); vis != 0 {
		t.Fatal("调用结束后控件应处于隐藏状态")
	}
}

// TestHiddenWinHTTPStatusReported：主文档 HTTP 4xx 在 WebView2 里报成 IsSuccess=false + WebErrorStatus=0，
// 错误必须还原出真实 HTTP 状态（回归：404 页面曾被报成「WebErrorStatus=0：未知错误」）。
func TestHiddenWinHTTPStatusReported(t *testing.T) {
	env := newHiddenTestEnv(t)
	_, err := env.h.BrowserReadHidden(context.Background(), "sess-404", "https://example.com/cadt-no-such-page-404", 1000, 2000)
	if err == nil {
		t.Fatal("404 页面应返回错误")
	}
	if !strings.Contains(err.Error(), "HTTP 404") {
		t.Fatalf("错误应报出 HTTP 404，实际：%v（日志：\n%s）", err, strings.Join(env.snapshotLogs(), "\n"))
	}
}

// TestHiddenWinReadAndReuse：脚本填充的内容读得到；实例按会话命名、复用；可见标签的绑定够不着它。
func TestHiddenWinReadAndReuse(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	page := `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="t">LOADING</div>` +
		`<a href="https://example.com/a">a</a><a href="https://example.com/a">dup</a><a href="/rel">rel</a>` +
		`<script>setTimeout(function(){document.getElementById('t').textContent='SCRIPT-FILLED VW='+window.innerWidth+'x'+window.innerHeight;document.title='Hidden OK';},300);</script></body></html>`
	url := hiddenTestFileURL(t, dir, "page.html", page)
	started := time.Now()
	res, err := env.h.BrowserReadHidden(context.Background(), "sess-a", url, 4000, 12000)
	if err != nil {
		t.Fatalf("BrowserReadHidden: %v（日志：\n%s）", err, strings.Join(env.snapshotLogs(), "\n"))
	}
	text, _ := res["text"].(string)
	if !strings.Contains(text, "SCRIPT-FILLED") || !strings.Contains(text, "VW=1280x800") {
		t.Fatalf("没读到脚本填充的内容（视口应为 1280x800）：%q", text)
	}
	if res["title"] != "Hidden OK" || res["settled"] != true || res["truncated"] != false {
		t.Fatalf("返回值不对：%#v", res)
	}
	links, _ := res["links"].([]string)
	if len(links) != 1 || links[0] != "https://example.com/a" {
		t.Fatalf("链接应去重且只留 http(s)：%v", links)
	}
	inst := hiddenTestInstance("sess-a")
	if inst == nil || filepath.Base(inst.profileDir) != "hidden-sess-a_h" {
		t.Fatalf("实例应按会话命名：inst=%v", inst)
	}
	if n := env.h.deps.CountProfileProcesses(inst.profileDir); n == 0 {
		t.Fatal("实例的进程组应当在")
	}
	hiddenTestAssertStowed(t, env, inst)
	if !ActiveProfileDirs()["hidden-sess-a_h"] {
		t.Fatal("ActiveProfileDirs 应包含存活隐藏实例的 profile")
	}
	// 可见标签页的全部绑定都找不到隐藏实例；可见标签页也不能用 hidden- 前缀
	if _, err := env.h.BrowserEval("hidden-sess-a", "1+1"); err == nil {
		t.Fatal("BrowserEval 不应能操作隐藏实例")
	}
	if err := env.h.BrowserSetBounds("hidden-sess-a", 0, 0, 100, 100, 0, 0); err == nil {
		t.Fatal("BrowserSetBounds 不应能摆位隐藏实例")
	}
	if _, err := env.h.BrowserOpen(nil, "hidden-x", "about:blank", "p", false); err == nil {
		t.Fatal("可见标签页不应能使用 hidden- 前缀")
	}
	// 同会话第二次调用复用实例（同一个浏览器主进程）
	if _, err := env.h.BrowserReadHidden(context.Background(), "sess-a", url, 4000, 12000); err != nil {
		t.Fatalf("第二次读取：%v", err)
	}
	again := hiddenTestInstance("sess-a")
	if again != inst || again.pid != inst.pid || env.countLog("hidden-sess-a：实例已创建") != 1 {
		t.Fatalf("同会话应只创建一个实例（创建日志 %d 条）", env.countLog("hidden-sess-a：实例已创建"))
	}
	t.Logf("首读 %dms；进程数 %d；日志里硬杀 %d 次", time.Since(started).Milliseconds(), env.h.deps.CountProfileProcesses(inst.profileDir), env.countLog("硬杀"))
	// 会话删除 → 实例、进程组、profile 目录全部回收
	profileDir := inst.profileDir
	if err := env.h.BrowserHiddenRelease("sess-a"); err != nil {
		t.Fatalf("BrowserHiddenRelease: %v", err)
	}
	hiddenTestWait(t, 15*time.Second, "名额释放", func() bool { return hiddenTestSessionGone("sess-a") })
	if _, err := os.Stat(profileDir); !os.IsNotExist(err) {
		t.Fatalf("profile 目录应被删除（err=%v）", err)
	}
	if n := env.h.deps.CountProfileProcesses(profileDir); n != 0 {
		t.Fatalf("释放后进程组应归零，实际 %d", n)
	}
	if err := env.h.BrowserHiddenRelease("sess-a"); err != nil {
		t.Fatalf("重复释放应幂等：%v", err)
	}
	// 正常关闭靠「关控制器 → 等进程树自己退」，一次都不该走到硬杀
	if n := env.countLog("硬杀"); n != 0 {
		t.Fatalf("正常关闭不应硬杀，实际 %d 次（日志：\n%s）", n, strings.Join(env.snapshotLogs(), "\n"))
	}
}

// TestHiddenWinStatusAndStop：状态查询能反映存活实例与最近一次读取；用户停止按标准善后
// 回收实例（进程组归零、profile 删除、名额归还），重复停止幂等。
func TestHiddenWinStatusAndStop(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	page := `<!doctype html><html><head><meta charset="utf-8"><title>Status Page</title></head>` +
		`<body><p>STATUS-BODY</p></body></html>`
	url := hiddenTestFileURL(t, dir, "status.html", page)

	// 没有实例时也要给出明确答案（面板每次打开弹层都会问一次）
	st, err := env.h.BrowserHiddenStatus("sess-status")
	if err != nil || st["live"] != false {
		t.Fatalf("无实例时状态应为 live=false：%#v err=%v", st, err)
	}

	res, err := env.h.BrowserReadHidden(context.Background(), "sess-status", url, 3000, 2000)
	if err != nil {
		t.Fatalf("BrowserReadHidden: %v（日志：\n%s）", err, strings.Join(env.snapshotLogs(), "\n"))
	}
	st, err = env.h.BrowserHiddenStatus("sess-status")
	if err != nil {
		t.Fatalf("BrowserHiddenStatus: %v", err)
	}
	if st["live"] != true || st["reading"] != false || st["ready"] != true {
		t.Fatalf("读完后状态应是「存活、空闲、已就绪」：%#v", st)
	}
	if st["title"] != "Status Page" {
		t.Fatalf("标题应来自最近一次读取：%#v", st)
	}
	if got, _ := st["url"].(string); got != res["url"] {
		t.Fatalf("状态里的地址应与读取结果一致：status=%q result=%q", got, res["url"])
	}
	if idle, _ := st["idleMs"].(int64); idle < 0 {
		t.Fatalf("idleMs 不应为负：%#v", st)
	}

	// 用户停止：实例、进程组、profile 目录全部回收（与会话删除走同一条善后）
	inst := hiddenTestInstance("sess-status")
	if inst == nil {
		t.Fatal("读取后应有存活实例")
	}
	profileDir := inst.profileDir
	if err := env.h.BrowserHiddenStop("sess-status"); err != nil {
		t.Fatalf("BrowserHiddenStop: %v", err)
	}
	hiddenTestWait(t, 15*time.Second, "停止后名额归还", func() bool { return hiddenTestSessionGone("sess-status") })
	if _, err := os.Stat(profileDir); !os.IsNotExist(err) {
		t.Fatalf("停止后 profile 目录应被删除（err=%v）", err)
	}
	if n := env.h.deps.CountProfileProcesses(profileDir); n != 0 {
		t.Fatalf("停止后进程组应归零，实际 %d", n)
	}
	if st, err := env.h.BrowserHiddenStatus("sess-status"); err != nil || st["live"] != false {
		t.Fatalf("停止后状态应为 live=false：%#v err=%v", st, err)
	}
	if err := env.h.BrowserHiddenStop("sess-status"); err != nil {
		t.Fatalf("重复停止应幂等：%v", err)
	}
}

// TestHiddenWinStopCancelsRead：读取卡在导航 / 就绪阶段时，用户停止要能打断等待，
// 让工具调用在预算内拿到「已被用户停止」，而不是干等到 60s 就绪窗口用完。
func TestHiddenWinStopCancelsRead(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	// 解析期死循环：readyState 永远到不了 complete，导航 / 就绪都不会自己结束
	page := `<!doctype html><html><head><meta charset="utf-8"></head><body><script>for(;;){}</script></body></html>`
	url := hiddenTestFileURL(t, dir, "loop.html", page)

	done := make(chan error, 1)
	go func() {
		_, err := env.h.BrowserReadHidden(context.Background(), "sess-stop", url, 60000, 1000)
		done <- err
	}()
	hiddenTestWait(t, 10*time.Second, "读取进入进行中", func() bool {
		st, err := env.h.BrowserHiddenStatus("sess-stop")
		return err == nil && st["live"] == true && st["reading"] == true
	})
	if err := env.h.BrowserHiddenStop("sess-stop"); err != nil {
		t.Fatalf("BrowserHiddenStop: %v", err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, errHiddenStopped) {
			t.Fatalf("读取应报「已被用户停止」，实际 err=%v", err)
		}
	case <-time.After(25 * time.Second):
		t.Fatal("停止后读取没有在 25s 内返回（取消没有生效）")
	}
	// 停止会顺手回收已存在的名额；等它确认消失，避免把进程留给后续用例
	hiddenTestWait(t, 20*time.Second, "停止后名额归还", func() bool { return hiddenTestSessionGone("sess-stop") })
}

// TestHiddenWinSSRF：端到端——回环地址被预检拒绝；绕过预检后靶机仍然零命中。
func TestHiddenWinSSRF(t *testing.T) {
	env := newHiddenTestEnv(t)
	var hits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte("secret"))
	}))
	defer target.Close()
	loop := target.Listener.Addr().String()
	ctx := context.Background()

	_, err := env.h.BrowserReadHidden(ctx, "s1", "http://"+loop+"/", 500, 1000)
	if err == nil || errors.Is(err, errHiddenCooldown) {
		t.Fatalf("回环地址应被预检拒绝，实际 err=%v", err)
	}
	// 换成「什么都放行」的校验器，模拟预检被绕过。私网地址（192.0.2.1 是文档段，不可路由）会交给代理，
	// 由代理在拨号期拒绝——这正是封 DNS 重绑定的那一层（代理对主文档回 403 时 Chromium 把导航判为失败）。
	env.h.deps.ValidateURL = func(context.Context, string) error { return nil }
	_, err = env.h.BrowserReadHidden(ctx, "s1", "http://192.0.2.1/", 500, 1000)
	if !errors.Is(err, errHiddenBlockedDial) {
		t.Fatalf("代理应在拨号期拒绝非公网地址，实际 err=%v", err)
	}
	// 回环字面量：Chromium 143 自己就会拦下（请求根本到不了代理）。无论哪一层拦，都必须是明确错误
	if _, err = env.h.BrowserReadHidden(ctx, "s1", "http://"+loop+"/", 500, 1000); err == nil || errors.Is(err, errHiddenCooldown) {
		t.Fatalf("回环地址应被拒绝，实际 err=%v", err)
	}
	// 页面内的请求同样到不了回环靶机：图片与 fetch 都失败，靶机零命中
	dir := t.TempDir()
	page := fmt.Sprintf(`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="o">PENDING</div><script>
var lines=[];
var img=new Image(); img.onload=function(){lines.push('img-LOADED')}; img.onerror=function(){lines.push('img-blocked')}; img.src='http://%s/img';
fetch('http://%s/x').then(function(r){return r.text()}).then(function(t){lines.push('fetch:'+t)},function(e){lines.push('fetch-blocked')});
setTimeout(function(){ document.getElementById('o').textContent = lines.sort().join('|'); }, 400);
</script></body></html>`, loop, loop)
	res, err := env.h.BrowserReadHidden(ctx, "s1", hiddenTestFileURL(t, dir, "p.html", page), 4000, 2000)
	if err != nil {
		t.Fatalf("file:// 页面读取：%v", err)
	}
	if text, _ := res["text"].(string); !strings.Contains(text, "img-blocked") || !strings.Contains(text, "fetch-blocked") {
		t.Fatalf("页面内指向回环的请求应全部失败，实际：%q", res["text"])
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("靶机不应收到任何请求，实际 %d 次", n)
	}
}

// TestHiddenWinGuards：默认对话框被抑制（alert 立即返回）；外部协议导航被取消；下载不会落盘。
func TestHiddenWinGuards(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	dlName := "cadt-hidden-test-download.txt"
	dlPath := filepath.Join(hiddenTestDownloadsDir(), dlName)
	preExisting := false
	if _, err := os.Stat(dlPath); err == nil {
		preExisting = true
	}
	page := `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="o">PENDING</div><script>
var lines=[];
function flush(){ document.getElementById('o').textContent = lines.slice().sort().join('|'); }
function add(s){ lines.push(s); flush(); }
try { alert('x'); add('alert-returned'); } catch(e) { add('alert-err'); }
try { add('confirm:'+confirm('y')); } catch(e) { add('confirm-err'); }
try { add('prompt:'+String(prompt('z'))); } catch(e) { add('prompt-err'); }
try { add('pc:'+typeof RTCPeerConnection); } catch(e) { add('pc-err'); }
// print：没有守卫时会让页面加载挂起到打印预览关闭（实测耗满 30s 导航预算）
try { window.print(); add('print-returned'); } catch(e) { add('print-err'); }
try { add('execprint:'+document.execCommand('print')); } catch(e) { add('execprint-err'); }
try { add('open:'+String(window.open('https://example.invalid/'))); } catch(e) { add('open-err'); }
// 守卫脚本进不了 Worker：Worker 里同样拿不到 RTCPeerConnection（143 运行时实测，运行时变了这条会红）
try {
  var w = new Worker(URL.createObjectURL(new Blob(["self.onmessage=function(){postMessage(typeof RTCPeerConnection)}"],{type:'text/javascript'})));
  w.onmessage = function(e){ add('worker-pc:'+e.data); };
  w.onerror = function(){ add('worker-error'); };
  w.postMessage(1);
} catch(e) { add('worker-throw:'+e.name); }
// 无网络也能触发一次真实下载：blob + download 属性
var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['hi'])); a.download = '` + dlName + `';
document.body.appendChild(a); a.click();
setTimeout(function(){ location.href = 'cadt-test-nope://probe'; }, 600);
</script></body></html>`
	res, err := env.h.BrowserReadHidden(context.Background(), "g1", hiddenTestFileURL(t, dir, "g.html", page), 3000, 2000)
	if err != nil {
		t.Fatalf("带 alert / print / 外部协议的页面应能正常读完：%v（日志：\n%s）", err, strings.Join(env.snapshotLogs(), "\n"))
	}
	text, _ := res["text"].(string)
	// 页面自己的内联脚本算出来的值写进了正文：它们反映的是页面世界，不是 ExecuteScript 的隔离世界
	for _, want := range []string{
		"alert-returned", "confirm:false", "prompt:null",
		"pc:undefined", "worker-pc:undefined", // WebRTC 守卫在页面世界与 Worker 里都生效
		"print-returned", "execprint:false", // 打印被摘掉，脚本不被挂起
		"open:null", // 弹窗是空操作，页面不会被带去别的地址
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("期望正文含 %q，实际 %q", want, text)
		}
	}
	if env.countLog("已拦截非白名单方案的导航") != 1 {
		t.Fatal("外部协议导航应被导航闸取消一次")
	}
	if env.countLog("已取消一次下载") != 1 {
		t.Fatal("下载应被下载闸取消一次")
	}
	if _, err := os.Stat(dlPath); err == nil && !preExisting {
		_ = os.Remove(dlPath)
		t.Fatal("下载不应落到用户的下载目录")
	}
	// 页面没有被带去外部协议：复位后仍在该页或 about:blank
	inst := hiddenTestInstance("g1")
	if inst == nil {
		t.Fatal("实例应仍可复用")
	}
}

// TestHiddenWinPool：同会话并发只建一个实例；三个会话并发时同时存在的实例数不超过名额上限。
func TestHiddenWinPool(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	quiet := hiddenTestFileURL(t, dir, "quiet.html", `<!doctype html><html><head><meta charset="utf-8"><title>quiet</title></head><body><div>QUIET</div></body></html>`)
	busy := hiddenTestFileURL(t, dir, "busy.html", `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="t">BUSY</div><script>setInterval(function(){document.getElementById('t').textContent='B'+Math.random();},50);</script></body></html>`)
	ctx := context.Background()

	var wg sync.WaitGroup
	errs := make(chan error, 5)
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := env.h.BrowserReadHidden(ctx, "same", quiet, 1500, 1000)
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("同会话并发读取：%v", err)
		}
	}
	if n := env.countLog("hidden-same：实例已创建"); n != 1 {
		t.Fatalf("同会话 5 个并发调用应只创建 1 个实例，实际 %d", n)
	}
	hiddenReleaseAllForTest(env.h)

	var peak atomic.Int32
	stop := make(chan struct{})
	go func() {
		tick := time.NewTicker(20 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				hiddenMu.Lock()
				n := len(hiddenLive) + len(hiddenHeld)
				hiddenMu.Unlock()
				if int32(n) > peak.Load() {
					peak.Store(int32(n))
				}
			}
		}
	}()
	errs = make(chan error, 3)
	for _, s := range []string{"a", "b", "c"} {
		wg.Add(1)
		go func(s string) {
			defer wg.Done()
			_, err := env.h.BrowserReadHidden(ctx, s, busy, 3500, 1000)
			if err != nil {
				errs <- fmt.Errorf("%s: %w", s, err)
			}
		}(s)
	}
	wg.Wait()
	close(stop)
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("三个会话并发：%v", err)
		}
	}
	if p := peak.Load(); p > hiddenMaxInstances {
		t.Fatalf("同时存在的隐藏实例数 %d 超过上限 %d", p, hiddenMaxInstances)
	}
	t.Logf("名额峰值 %d；硬杀 %d 次", peak.Load(), env.countLog("硬杀"))
	// 释放全部名额后，三个会话的进程组都应归零
	profiles := []string{env.h.hiddenProfileDir("a"), env.h.hiddenProfileDir("b"), env.h.hiddenProfileDir("c")}
	hiddenReleaseAllForTest(env.h)
	for i, dir := range profiles {
		hiddenTestWait(t, 10*time.Second, []string{"a", "b", "c"}[i]+" 进程组归零", func() bool { return env.h.deps.CountProfileProcesses(dir) == 0 })
	}
}

// TestHiddenWinCancelRetires：页面卡死时取消调用，调用在预算内返回且实例被整组回收，随后同会话可正常重建。
func TestHiddenWinCancelRetires(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	stuck := hiddenTestFileURL(t, dir, "stuck.html", `<!doctype html><html><head><meta charset="utf-8"></head><body><div>STUCK</div><script>while(true){}</script></body></html>`)
	quiet := hiddenTestFileURL(t, dir, "ok.html", `<!doctype html><html><head><meta charset="utf-8"></head><body><div>AFTER-STUCK-OK</div></body></html>`)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(1500*time.Millisecond, cancel)
	started := time.Now()
	_, err := env.h.BrowserReadHidden(ctx, "c1", stuck, 3000, 1000)
	cancel()
	if err == nil {
		t.Fatal("卡死页面的调用应报错")
	}
	if elapsed := time.Since(started); elapsed > 20*time.Second {
		t.Fatalf("取消后应在预算内返回，实际 %dms", elapsed.Milliseconds())
	}
	profileDir := env.h.hiddenProfileDir("c1")
	hiddenTestWait(t, 15*time.Second, "卡死实例的进程组归零", func() bool { return env.h.deps.CountProfileProcesses(profileDir) == 0 })
	// 不进冷却：这是页面的问题，不是运行时故障
	res, err := env.h.BrowserReadHidden(context.Background(), "c1", quiet, 3000, 1000)
	if err != nil {
		t.Fatalf("卡死回收后同会话应能重建并读取：%v", err)
	}
	if text, _ := res["text"].(string); !strings.Contains(text, "AFTER-STUCK-OK") {
		t.Fatalf("重建后的读取结果不对：%q", res["text"])
	}
}

// TestHiddenWinHardKill：关闭任务发不出去（宿主线程被占住）时按身份核验硬杀；
// 另一个 profile 的实例是对照，它必须存活且仍可使用。
func TestHiddenWinHardKill(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	page := hiddenTestFileURL(t, dir, "page.html", `<!doctype html><html><head><meta charset="utf-8"></head><body><div>HARD-KILL</div></body></html>`)
	ctx := context.Background()
	for _, s := range []string{"victim", "control"} {
		if _, err := env.h.BrowserReadHidden(ctx, s, page, 1500, 1000); err != nil {
			t.Fatalf("预读 %s：%v", s, err)
		}
	}
	victim, control := hiddenTestInstance("victim"), hiddenTestInstance("control")
	if victim == nil || control == nil {
		t.Fatal("两个实例都应存在")
	}

	// 故障注入：占住宿主线程（关闭任务排不上队）+ 把关闭预算压到极小
	hostBusy := make(chan struct{})
	release := make(chan struct{})
	hostFreed := make(chan struct{})
	go func() {
		_ = browserHostRun(func() {
			close(hostBusy)
			<-release
		})
		close(hostFreed)
	}()
	<-hostBusy
	// 断言失败也要放开宿主线程：否则同包后面所有宿主任务都会逐个超时
	var freeOnce sync.Once
	freeHost := func() { freeOnce.Do(func() { close(release); <-hostFreed }) }
	t.Cleanup(freeHost)
	env.h.deps.HiddenCloseBudget = 5 * time.Millisecond
	gone := env.h.hiddenDestroy(victim, "测试注入：宿主线程卡住")
	if !gone {
		freeHost()
		t.Fatal("关闭任务超时后应硬杀并确认进程组归零")
	}
	if n := env.h.deps.CountProfileProcesses(victim.profileDir); n != 0 {
		freeHost()
		t.Fatalf("硬杀后 victim 的进程组应归零，实际 %d", n)
	}
	if n := env.h.deps.CountProfileProcesses(control.profileDir); n == 0 {
		freeHost()
		t.Fatal("对照实例被误杀了")
	}
	if env.countLog("硬杀") == 0 {
		freeHost()
		t.Fatal("硬杀应记 WARN（带核验依据）")
	}
	freeHost()

	// 对照实例仍可正常使用
	res, err := env.h.BrowserReadHidden(ctx, "control", page, 1500, 1000)
	if err != nil {
		t.Fatalf("对照实例应仍可用：%v", err)
	}
	if text, _ := res["text"].(string); !strings.Contains(text, "HARD-KILL") {
		t.Fatalf("对照实例的读取结果不对：%q", res["text"])
	}
}

// TestHiddenWinCooldownAndSweep：创建失败进冷却，冷却期内不创建实例；启动清扫只动过期的 hidden-* 目录。
func TestHiddenWinCooldownAndSweep(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	page := hiddenTestFileURL(t, dir, "page.html", `<!doctype html><html><body><div>X</div></body></html>`)
	ctx := context.Background()
	// 代理起不来 → 创建失败 → 冷却
	env.h.deps.NewGuardProxy = func() (GuardProxy, error) { return nil, errors.New("注入：代理启动失败") }
	if _, err := env.h.BrowserReadHidden(ctx, "k1", page, 500, 500); err == nil {
		t.Fatal("创建失败应报错")
	}
	_, err := env.h.BrowserReadHidden(ctx, "k1", page, 500, 500)
	if !errors.Is(err, errHiddenCooldown) {
		t.Fatalf("创建失败后的下一次调用应落在冷却期里，实际：%v", err)
	}
	// 代理是在「开始创建」之前建的：冷却期内连代理都不该再起
	if n := env.countLog("新建回环代理失败"); n != 1 {
		t.Fatalf("冷却期内的调用不应再次尝试创建（代理启动失败应只记 1 次），实际 %d 次", n)
	}

	// 启动清扫
	mk := func(name string, age time.Duration) string {
		d := filepath.Join(env.root, name, "EBWebView")
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		marker := filepath.Join(d, "marker")
		if err := os.WriteFile(marker, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		old := time.Now().Add(-age)
		_ = os.Chtimes(marker, old, old)
		_ = os.Chtimes(d, old, old)
		_ = os.Chtimes(filepath.Dir(d), old, old)
		return filepath.Dir(d)
	}
	stale := mk("hidden-stale_h", time.Hour)
	fresh := mk("hidden-fresh_h", time.Minute)
	if err := os.MkdirAll(filepath.Join(env.root, "visible-tab_x"), 0o755); err != nil {
		t.Fatal(err)
	}
	env.h.hiddenSweepStale()
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("过期的隐藏 profile 应被清扫（err=%v）", err)
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("未过期的隐藏 profile 不能动（可能是别的进程在用）：%v", err)
	}
	if _, err := os.Stat(filepath.Join(env.root, "visible-tab_x")); err != nil {
		t.Fatalf("非 hidden- 前缀的目录不在清扫范围：%v", err)
	}
}

func hiddenTestDownloadsDir() string {
	if dir, err := windows.KnownFolderPath(windows.FOLDERID_Downloads, 0); err == nil {
		return dir
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Downloads")
}

// TestHiddenWinFileRedirectLocked：前端只授权了起始文件。本地页面用 meta refresh / location 跳到别的
// 本地文件时必须被拦下、不带回目标文件的内容；拦下之后实例照常可用（不必重建）。
func TestHiddenWinFileRedirectLocked(t *testing.T) {
	env := newHiddenTestEnv(t)
	dir := t.TempDir()
	secretURL := hiddenTestFileURL(t, dir, "secret.txt", "FILE-REDIRECT-SECRET-TOKEN")
	pages := []string{
		`<!doctype html><html><head><meta http-equiv="refresh" content="0;url=` + secretURL + `"></head><body>launcher-a</body></html>`,
		`<!doctype html><html><body>launcher-b<script>location.replace("` + secretURL + `");</script></body></html>`,
	}
	ctx := context.Background()
	for i, page := range pages {
		url := hiddenTestFileURL(t, dir, fmt.Sprintf("launcher-%d.html", i), page)
		res, err := env.h.BrowserReadHidden(ctx, "sess-lock", url, 2500, 2000)
		if !errors.Is(err, errHiddenFileRedirect) {
			t.Fatalf("第 %d 个页面：应报「该文件会跳转」，实际 err=%v res=%v（日志：\n%s）",
				i, err, res, strings.Join(env.snapshotLogs(), "\n"))
		}
		if res != nil || strings.Contains(err.Error(), "FILE-REDIRECT-SECRET-TOKEN") {
			t.Fatalf("拦截后不应带出跳转目标的内容：res=%v err=%v", res, err)
		}
	}
	if n := env.countLog("已拦截本地文件页面的跳转"); n != 2 {
		t.Fatalf("两次跳转都应被导航闸取消，实际 %d 次", n)
	}
	// 同目录下的普通文件照常可读：锁随复位解除，实例不必重建
	plain := hiddenTestFileURL(t, dir, "plain.html", `<!doctype html><html><body><p>PLAIN-AFTER-LOCK</p></body></html>`)
	res, err := env.h.BrowserReadHidden(ctx, "sess-lock", plain, 2500, 2000)
	if err != nil || !strings.Contains(fmt.Sprint(res["text"]), "PLAIN-AFTER-LOCK") {
		t.Fatalf("拦截之后普通文件应照常可读：err=%v res=%v", err, res)
	}
	if n := env.countLog("hidden-sess-lock：实例已创建"); n != 1 {
		t.Fatalf("拦截跳转不该触发实例重建，实际创建了 %d 次", n)
	}
}

// TestHiddenWinFileUNCBlocked：file://主机/共享 是网络共享，会走 SMB 去连别的机器。
// 顶层地址在预检就被拒；页面里的子框架导航被取消；子资源能拦就拦。
func TestHiddenWinFileUNCBlocked(t *testing.T) {
	env := newHiddenTestEnv(t)
	ctx := context.Background()
	for _, raw := range []string{"file://127.0.0.1/c$/x.html", `file:\127.0.0.1\c$\x.html`, "file:////127.0.0.1/c$/x.html"} {
		if _, err := env.h.BrowserReadHidden(ctx, "sess-unc", raw, 500, 500); err == nil {
			t.Fatalf("网络共享形式的顶层地址应被预检拒绝：%q", raw)
		}
	}
	dir := t.TempDir()
	page := `<!doctype html><html><head><meta charset="utf-8"></head><body><p>UNC-PAGE-BODY</p>` +
		`<img src="file://127.0.0.1/cadt-hidden-test/nope.png"><iframe src="file://127.0.0.1/cadt-hidden-test/frame.html"></iframe></body></html>`
	res, err := env.h.BrowserReadHidden(ctx, "sess-unc", hiddenTestFileURL(t, dir, "unc.html", page), 2500, 2000)
	if err != nil {
		t.Fatalf("页面本身应能读完：%v", err)
	}
	if text, _ := res["text"].(string); !strings.Contains(text, "UNC-PAGE-BODY") {
		t.Fatalf("正文不对：%q", res["text"])
	}
	if n := env.countLog("已拦截子框架导航"); n == 0 {
		t.Fatal("指向网络共享的子框架应被导航闸取消")
	}
	// img 这一条取决于 WebView2 是否为 file: 请求引发 WebResourceRequested：拦到了记日志，拦不到也无从观测
	t.Logf("指向网络共享的 img 子资源被请求拦截层拦下 %d 次", env.countLog("已拦截指向网络共享的本地文件请求"))
}

// TestHiddenWinBackToBackNav：同会话背靠背读取时，上一次复位（about:blank）的完成事件会晚于本次导航
// 到达。必须按 NavigationId 关联，否则失败页会被当成「成功 + 空正文」。
// 失败的目标用回环地址（Chromium 对它的顶层导航直接判失败；注意不存在的 file:// 在 WebView2 里
// 算「导航成功 + 空文档」，拿它测不出问题），预检换成放行，好让请求走到导航那一步。
func TestHiddenWinBackToBackNav(t *testing.T) {
	env := newHiddenTestEnv(t)
	env.h.deps.ValidateURL = func(context.Context, string) error { return nil }
	dir := t.TempDir()
	page := hiddenTestFileURL(t, dir, "page.html", `<!doctype html><html><body><p>B2B-OK</p></body></html>`)
	ctx := context.Background()
	for i := 0; i < 3; i++ {
		if _, err := env.h.BrowserReadHidden(ctx, "b2b", page, 1500, 1000); err != nil {
			t.Fatalf("第 %d 轮正常读取：%v", i, err)
		}
		res, err := env.h.BrowserReadHidden(ctx, "b2b", "http://127.0.0.1:1/", 1500, 1000)
		if err == nil {
			t.Fatalf("导航失败的目标应报错，而不是成功返回（res=%v）", res)
		}
	}
}

// TestHiddenCooldownSequence：冷却 5 → 10 → 20 → 40 → 60 秒（封顶）；每连续 5 次失败熔断 10 分钟，
// 熔断到期后还在失败照样再熔断（第 10 次）；成功一次清零。不碰 WebView2。
func TestHiddenCooldownSequence(t *testing.T) {
	hiddenResetPoolForTest()
	defer hiddenResetPoolForTest()
	want := []time.Duration{5, 10, 20, 40, 60, 60, 60, 60, 60, 60}
	var prevBreaker time.Time
	for i, w := range want {
		before := time.Now()
		hiddenNoteFailure(nil, "测试", errors.New("注入失败"))
		hiddenMu.Lock()
		cool, breaker := hiddenCooldownUntil, hiddenBreakerUntil
		hiddenMu.Unlock()
		if got := cool.Sub(before); got < w*time.Second || got > w*time.Second+2*time.Second {
			t.Fatalf("第 %d 次失败的冷却应为 %v，实际 %v", i+1, w, got)
		}
		// 熔断时刻只在「次数是 5 的倍数」时改写；别的时候保持上一次的值不动
		if i%hiddenBreakerAfter == hiddenBreakerAfter-1 {
			if got := breaker.Sub(before); got < hiddenBreakerFor-time.Second {
				t.Fatalf("第 %d 次失败应熔断 %v，实际 %v", i+1, hiddenBreakerFor, got)
			}
		} else if !breaker.Equal(prevBreaker) {
			t.Fatalf("第 %d 次失败不该熔断", i+1)
		}
		prevBreaker = breaker
	}
	hiddenNoteSuccess()
	hiddenMu.Lock()
	failures, cool, breaker := hiddenFailures, hiddenCooldownUntil, hiddenBreakerUntil
	hiddenMu.Unlock()
	if failures != 0 || !cool.IsZero() || !breaker.IsZero() {
		t.Fatalf("成功一次应清零：failures=%d cool=%v breaker=%v", failures, cool, breaker)
	}
}

// TestHiddenHeldSlotRetried：关闭善后确认不了的名额不能永远占着。回收循环要能「数进程 → 硬杀 → 核实 →
// 归还」，而且不动调用闸被占着的名额（那是在途调用正在用的实例）。不碰 WebView2。
func TestHiddenHeldSlotRetried(t *testing.T) {
	hiddenResetPoolForTest()
	defer hiddenResetPoolForTest()
	procs, kills := 1, 0
	h := &Host{deps: Deps{
		Logf:                  func(string, string, ...any) {},
		CountProfileProcesses: func(string) int { return procs },
		KillProfileProcesses: func(string) (int, error) {
			kills++
			if kills >= 2 { // 第一次硬杀没杀干净，第二次才归零
				procs = 0
			}
			return 1, nil
		},
	}}
	slot := &hiddenSlot{session: "s", profileDir: filepath.Join(t.TempDir(), "hidden-s_h"), gate: make(chan struct{}, 1)}
	inst := &hiddenInstance{id: "hidden-s", profileDir: slot.profileDir}
	inst.destroyed.Store(true) // 善后已经执行过一遍、当时没确认归零（destroyOnce 的缓存是 false）
	slot.inst = inst
	hiddenHoldSlot(slot)
	held := func() bool {
		hiddenMu.Lock()
		defer hiddenMu.Unlock()
		_, ok := hiddenHeld[slot]
		return ok
	}
	// 在途调用占着闸：不动
	slot.gate <- struct{}{}
	h.hiddenReapHeld(slot)
	if kills != 0 || !held() {
		t.Fatalf("调用闸被占着的名额不该被动：kills=%d held=%v", kills, held())
	}
	<-slot.gate
	h.hiddenReapHeld(slot)
	if kills != 1 || !held() {
		t.Fatalf("硬杀后还没归零，名额应继续占用：kills=%d held=%v", kills, held())
	}
	h.hiddenReapHeld(slot)
	if kills != 2 || held() {
		t.Fatalf("进程组归零后名额应归还：kills=%d held=%v", kills, held())
	}
}
