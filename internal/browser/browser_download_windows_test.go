//go:build windows

package browser

// 下载闸（browser_download_windows.go）的测试。
//
// 前三个用例用假 COM 对象，不依赖 WebView2 运行时，随常规 go test 跑；
// TestGuardDownloadsNative 在真实运行时上做端到端确认，默认跳过，见它的注释。

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

// ---- 假 COM 对象 ----
//
// COM 对象首字段是 vtable 指针，这里用同样的内存布局冒充 ICoreWebView2 / ICoreWebView2_4 /
// DownloadStartingEventArgs / ICoreWebView2Controller，槽位号与生产代码用的常量一一对应。
// 回调都是包级且只建一次：windows.NewCallback 每调用一次就永久占一个 Go 回调槽。

type fakeVtable [wvVtblSlots]uintptr

type fakeCom struct {
	vtbl *fakeVtable
}

const (
	// fakeControllerSlotGetCoreWebView2 是 ICoreWebView2Controller::get_CoreWebView2 的槽位
	// （IUnknown 3 + IDL 顺序 22 个，Close 排在 24，见 browser_com_windows.go 的 wvControllerSlotClose）。
	fakeControllerSlotGetCoreWebView2 = 25
	// wvDownloadStartingSlotGetCancel 是 ICoreWebView2DownloadStartingEventArgs::get_Cancel 的槽位
	// （IUnknown 3 + get_DownloadOperation 3 + get_Cancel 4；put_Cancel 是 5，见 browser_events_windows.go）。
	// 只有测试里的观察处理器读它。
	wvDownloadStartingSlotGetCancel = 4
)

const (
	fakeSOK          = uintptr(0)
	fakeENoInterface = uintptr(0x80004002)
	fakeEPointer     = uintptr(0x80004003)
	fakeEFail        = uintptr(0x80004005)
)

var (
	fakeCore      = &fakeCom{vtbl: &fakeCoreVtbl}
	fakeCore4     = &fakeCom{vtbl: &fakeCore4Vtbl}
	fakeArgs      = &fakeCom{vtbl: &fakeArgsVtbl}
	fakeCtrl      = &fakeCom{vtbl: &fakeCtrlVtbl}
	fakeCoreVtbl  fakeVtable
	fakeCore4Vtbl fakeVtable
	fakeArgsVtbl  fakeVtable
	fakeCtrlVtbl  fakeVtable
)

func init() {
	fakeCoreVtbl[0] = windows.NewCallback(fakeQueryInterface)
	fakeCoreVtbl[1] = windows.NewCallback(fakeAddRef)
	fakeCoreVtbl[2] = windows.NewCallback(fakeRelease)
	fakeCore4Vtbl[1] = windows.NewCallback(fakeAddRef)
	fakeCore4Vtbl[2] = windows.NewCallback(fakeRelease)
	fakeCore4Vtbl[wvSlot4AddDownloadStarting] = windows.NewCallback(fakeAddDownloadStarting)
	fakeArgsVtbl[wvDownloadStartingSlotGetCancel] = windows.NewCallback(fakeGetCancel)
	fakeArgsVtbl[wvDownloadStartingSlotPutCancel] = windows.NewCallback(fakePutCancel)
	fakeCtrlVtbl[fakeControllerSlotGetCoreWebView2] = windows.NewCallback(fakeGetCoreWebView2)
}

// fakeComState 是假对象上被调过什么、返回什么的记录，用例开头 reset。
type fakeComState struct {
	sync.Mutex
	qi       []windows.GUID // 核心上被问过的 IID
	noI4     bool           // 让 QueryInterface 拒绝 ICoreWebView2_4（模拟旧运行时）
	handlers []uintptr      // add_DownloadStarting 收到的处理器
	addHR    uintptr        // add_DownloadStarting 的返回值（注入失败用）
	cancel   int32          // 参数对象上 Cancel 的当前值
	releases map[uintptr]int
}

var fakeState = fakeComState{addHR: fakeSOK, releases: map[uintptr]int{}}

func (s *fakeComState) reset(t *testing.T) {
	t.Helper()
	s.Lock()
	defer s.Unlock()
	s.qi = nil
	s.noI4 = false
	s.handlers = nil
	s.addHR = fakeSOK
	s.cancel = 0
	s.releases = map[uintptr]int{}
}

func (s *fakeComState) set(noI4 bool, addHR uintptr) {
	s.Lock()
	defer s.Unlock()
	s.noI4 = noI4
	s.addHR = addHR
}

func fakeQueryInterface(this, riid, ppv uintptr) uintptr {
	if riid == 0 || ppv == 0 {
		return fakeEPointer
	}
	out := (*uintptr)(unsafe.Pointer(ppv))
	*out = 0
	g := *(*windows.GUID)(unsafe.Pointer(riid))
	fakeState.Lock()
	defer fakeState.Unlock()
	fakeState.qi = append(fakeState.qi, g)
	switch {
	case g == browserIUnknownGUID:
		*out = this
	case this == uintptr(unsafe.Pointer(fakeCore)) && g == wvIIDCoreWebView2_4 && !fakeState.noI4:
		*out = uintptr(unsafe.Pointer(fakeCore4))
	default:
		return fakeENoInterface
	}
	return fakeSOK
}

func fakeAddRef(uintptr) uintptr { return 2 }

func fakeRelease(this uintptr) uintptr {
	fakeState.Lock()
	defer fakeState.Unlock()
	fakeState.releases[this]++
	return 1
}

func fakeAddDownloadStarting(_, handler, token uintptr) uintptr {
	fakeState.Lock()
	defer fakeState.Unlock()
	fakeState.handlers = append(fakeState.handlers, handler)
	if token != 0 {
		*(*int64)(unsafe.Pointer(token)) = int64(len(fakeState.handlers))
	}
	return fakeState.addHR
}

func fakeGetCancel(_, out uintptr) uintptr {
	fakeState.Lock()
	defer fakeState.Unlock()
	*(*int32)(unsafe.Pointer(out)) = fakeState.cancel
	return fakeSOK
}

func fakePutCancel(_, value uintptr) uintptr {
	fakeState.Lock()
	defer fakeState.Unlock()
	fakeState.cancel = int32(value)
	return fakeSOK
}

func fakeGetCoreWebView2(_, out uintptr) uintptr {
	*(*uintptr)(unsafe.Pointer(out)) = uintptr(unsafe.Pointer(fakeCore))
	return fakeSOK
}

func fakeHandlers() []uintptr {
	fakeState.Lock()
	defer fakeState.Unlock()
	return append([]uintptr(nil), fakeState.handlers...)
}

func fakeLastHandler() uintptr {
	handlers := fakeHandlers()
	return handlers[len(handlers)-1]
}

func fakeQueryInterfaces() []windows.GUID {
	fakeState.Lock()
	defer fakeState.Unlock()
	return append([]windows.GUID(nil), fakeState.qi...)
}

func fakeCancelValue() int32 {
	fakeState.Lock()
	defer fakeState.Unlock()
	return fakeState.cancel
}

func fakeReleaseCount(obj *fakeCom) int {
	fakeState.Lock()
	defer fakeState.Unlock()
	return fakeState.releases[uintptr(unsafe.Pointer(obj))]
}

// fakeChromium 造一个控制器指向假对象的 Chromium 实例。controller 是未导出字段，
// 按根壳 chromiumOf 的办法反射写。
func fakeChromium(t *testing.T, withController bool) *edge.Chromium {
	t.Helper()
	ch := edge.NewChromium()
	if !withController {
		return ch
	}
	field := reflect.ValueOf(ch).Elem().FieldByName("controller")
	if !field.IsValid() || field.Kind() != reflect.Ptr {
		t.Fatal("edge.Chromium 没有 controller 指针字段（封装层结构变了？）")
	}
	ctrl := (*edge.ICoreWebView2Controller)(unsafe.Pointer(fakeCtrl))
	reflect.NewAt(field.Type(), unsafe.Pointer(field.UnsafeAddr())).Elem().Set(reflect.ValueOf(ctrl))
	return ch
}

// TestGuardDownloadsCancelsDownloadStarting：挂闸之后，原生每报一次 DownloadStarting，
// 参数对象上的 Cancel 就被置为 true，并留一条日志。
func TestGuardDownloadsCancelsDownloadStarting(t *testing.T) {
	fakeState.reset(t)
	ch := fakeChromium(t, true)
	var logged []string
	logf := func(level, format string, args ...any) {
		logged = append(logged, level+"|"+fmt.Sprintf(format, args...))
	}
	if err := GuardDownloads(ch, logf); err != nil {
		t.Fatalf("GuardDownloads：%v", err)
	}
	handlers := fakeHandlers()
	if len(handlers) != 1 {
		t.Fatalf("add_DownloadStarting 被调 %d 次，期望 1 次", len(handlers))
	}
	// 核心上只问过 ICoreWebView2_4：别的 IID 答错了，原生会按别的接口布局来调
	if qi := fakeQueryInterfaces(); len(qi) != 1 || qi[0] != wvIIDCoreWebView2_4 {
		t.Fatalf("核心上的 QueryInterface = %v，期望只问一次 ICoreWebView2_4", qi)
	}
	if !handlerLive(handlers[0]) {
		t.Fatal("处理器创建后未登记保活：原生握着它的地址，GC 回收后回调就是释放后使用")
	}
	h := (*browserEventHandler)(unsafe.Pointer(handlers[0]))
	browserEventHandlerInvoke(h, 0, nil) // args 为空：不做事
	if got := fakeCancelValue(); got != 0 {
		t.Fatalf("args 为空时 Cancel 被改成 %d，期望不变（0）", got)
	}
	browserEventHandlerInvoke(h, 0, unsafe.Pointer(fakeArgs))
	if got := fakeCancelValue(); got != 1 {
		t.Fatalf("Cancel = %d，期望 1（true）", got)
	}
	if len(logged) != 1 || logged[0] != "warn|已取消一次下载" {
		t.Fatalf("日志 = %q，期望一条 warn 已取消一次下载", logged)
	}
	// GetCoreWebView2 与 QueryInterface(ICoreWebView2_4) 各拿了一份接口引用，挂完必须归还：
	// 每次导航完成都会走到这里，漏还就是稳定泄漏
	if core, i4 := fakeReleaseCount(fakeCore), fakeReleaseCount(fakeCore4); core != 1 || i4 != 1 {
		t.Fatalf("接口引用归还：核心 %d 次、ICoreWebView2_4 %d 次，期望各 1 次", core, i4)
	}
	// logf 为空也不能 panic
	if err := GuardDownloads(fakeChromium(t, true), nil); err != nil {
		t.Fatalf("logf 为空：GuardDownloads：%v", err)
	}
	browserEventHandlerInvoke((*browserEventHandler)(unsafe.Pointer(fakeLastHandler())), 0, unsafe.Pointer(fakeArgs))
	if got := fakeCancelValue(); got != 1 {
		t.Fatalf("logf 为空时 Cancel = %d，期望 1", got)
	}
}

// TestGuardDownloadsIdempotentPerInstance：同一个实例重复挂是空操作（每次导航完成都会调一次）；
// 换了实例（控制器崩溃恢复）必须重新挂。
func TestGuardDownloadsIdempotentPerInstance(t *testing.T) {
	fakeState.reset(t)
	ch := fakeChromium(t, true)
	for i := 0; i < 3; i++ {
		if err := GuardDownloads(ch, nil); err != nil {
			t.Fatalf("第 %d 次 GuardDownloads：%v", i+1, err)
		}
	}
	if n := len(fakeHandlers()); n != 1 {
		t.Fatalf("同一实例挂 3 次后 add_DownloadStarting 被调 %d 次，期望 1 次", n)
	}
	rebuilt := fakeChromium(t, true)
	if err := GuardDownloads(rebuilt, nil); err != nil {
		t.Fatalf("新实例 GuardDownloads：%v", err)
	}
	if n := len(fakeHandlers()); n != 2 {
		t.Fatalf("换了实例后 add_DownloadStarting 被调 %d 次，期望 2 次（新实例必须重新挂）", n)
	}
	if err := GuardDownloads(ch, nil); err != nil {
		t.Fatalf("回旧实例再 GuardDownloads：%v", err)
	}
	if n := len(fakeHandlers()); n != 2 {
		t.Fatalf("回旧实例后 add_DownloadStarting 被调 %d 次，期望仍是 2 次", n)
	}
}

// TestGuardDownloadsFailuresLeaveNoRecord：失败不留「已挂」记录——调用方靠重试补挂，
// 失败若被记成成功，下一次就被幂等吞掉，这个核心从此没有闸。
func TestGuardDownloadsFailuresLeaveNoRecord(t *testing.T) {
	fakeState.reset(t)
	if err := GuardDownloads(nil, nil); err == nil {
		t.Fatal("chromium 为空应返回错误")
	}
	if err := GuardDownloads(fakeChromium(t, false), nil); err == nil {
		t.Fatal("控制器未就绪应返回错误")
	}
	if n := len(fakeHandlers()); n != 0 {
		t.Fatalf("前两项失败后 add_DownloadStarting 被调 %d 次，期望 0 次", n)
	}

	ch := fakeChromium(t, true)
	fakeState.set(true, fakeSOK)
	if err := GuardDownloads(ch, nil); err == nil {
		t.Fatal("运行时不支持 ICoreWebView2_4 应返回错误")
	}
	fakeState.set(false, fakeEFail)
	if err := GuardDownloads(ch, nil); err == nil {
		t.Fatal("add_DownloadStarting 失败应返回错误")
	}
	if n := len(fakeHandlers()); n != 1 {
		t.Fatalf("注入失败期间 add_DownloadStarting 被调 %d 次，期望 1 次（QI 被拒那次到不了 add）", n)
	}
	fakeState.set(false, fakeSOK)
	if err := GuardDownloads(ch, nil); err != nil {
		t.Fatalf("故障恢复后重试：%v", err)
	}
	if n := len(fakeHandlers()); n != 2 {
		t.Fatalf("重试后 add_DownloadStarting 被调 %d 次，期望 2 次（前一次失败的登记不算数）", n)
	}
	if !handlerLive(fakeLastHandler()) {
		t.Fatal("重试挂上的处理器未登记保活")
	}
}

// TestGuardDownloadsNative：真实 WebView2 运行时上的端到端确认——挂闸之后，导航到「附件响应」的下载
// 在开始前就被取消。默认跳过（会拉起浏览器进程），显式运行：
//
//	DATALENS_BROWSER_LOCAL_SMOKE=1 go test -v -run TestGuardDownloadsNative -timeout 180s ./internal/browser
//
// 判定不靠「文件没出现」：同一个核心上再挂一个观察处理器，它必须被调到（事件真的发生了），并且读到的
// Cancel 是 true。对照实例不挂闸，观察处理器读到的必须是 false——证明读的是真标志位，不是恒真。
// 观察处理器读完会自己取消，探针文件不会落盘；收尾再查一次下载目录兜底。
func TestGuardDownloadsNative(t *testing.T) {
	if os.Getenv("DATALENS_BROWSER_LOCAL_SMOKE") != "1" {
		t.Skip("local synthetic WebView2 test")
	}
	probe := fmt.Sprintf("cadt-download-guard-probe-%d.txt", os.Getpid())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="`+probe+`"`)
		_, _ = fmt.Fprint(w, "cadt download guard probe\n")
	}))
	defer srv.Close()
	// 落盘兜底：这个名字只可能由本测试写出，出现即失败并清掉
	defer func() {
		if home, err := os.UserHomeDir(); err == nil {
			p := filepath.Join(home, "Downloads", probe)
			if data, err := os.ReadFile(p); err == nil {
				_ = os.Remove(p)
				t.Errorf("探针下载落盘了：%s（%d 字节）", p, len(data))
			}
		}
	}()
	hwnd := hiddenTestWindow(t)
	profile := t.TempDir()

	type variant struct {
		ch       *edge.Chromium
		observer *browserEventHandler
		process  windows.Handle
		observed chan int32
	}
	// start 建一个真实 WebView2，按需挂闸，再挂观察处理器，然后导航到附件响应。
	start := func(name string, guarded bool) (*variant, error) {
		v := &variant{observed: make(chan int32, 4)}
		var err error
		jobErr := browserHostRunWith(90*time.Second, func() {
			v.ch = edge.NewChromium()
			ch := v.ch
			ch.DataPath = filepath.Join(profile, name) // 不落到 %AppData%\<测试程序名>
			if !ch.Embed(hwnd) {
				if e := ch.EmbedErr(); e != nil {
					err = e
				} else {
					err = errors.New("Embed 返回 false")
				}
				return
			}
			if guarded {
				// 同一实例连挂两次：真实核心上的幂等
				for i := 0; i < 2; i++ {
					if err = GuardDownloads(ch, nil); err != nil {
						return
					}
				}
			}
			core, e := ch.GetController().GetCoreWebView2()
			if e != nil {
				err = e
				return
			}
			defer wvRelease(unsafe.Pointer(core))
			pid, e := wvInt32Out(core, wvSlotGetBrowserProcessID)
			if e != nil {
				err = e
				return
			}
			process, e := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
			if e != nil {
				err = e
				return
			}
			v.process = process
			observed := v.observed
			v.observer = newBrowserEventHandler(wvIIDDownloadStartingEventHandler, nil, func(_, args uintptr) {
				if args == 0 {
					return
				}
				cancel, e := wvInt32Out((*edge.ICoreWebView2)(unsafe.Pointer(args)), wvDownloadStartingSlotGetCancel)
				// 读完就取消：对照实例没有闸，不取消探针会真的写进下载目录
				_ = wvSlotPutBool(unsafe.Pointer(args), wvDownloadStartingSlotPutCancel, true)
				if e != nil {
					observed <- -1
					return
				}
				observed <- cancel
			})
			if err = wvAddDownloadCancel(core, v.observer); err != nil {
				v.observer = nil // 登记失败时 wvAddDownloadCancel 已放掉它在登记表里的引用
				return
			}
			ch.Navigate(srv.URL + "/")
		})
		return v, errors.Join(jobErr, err)
	}
	stop := func(v *variant) {
		t.Helper()
		if v.ch == nil {
			return
		}
		_ = browserHostRun(func() {
			if ctrl := v.ch.GetController(); ctrl != nil {
				_ = wvControllerClose(ctrl)
			}
		})
		// 与隐藏实例同一顺序：核心关掉之后再还观察处理器的引用
		if v.observer != nil {
			browserHandlerReleaseAll([]*browserEventHandler{v.observer})
		}
		if v.process != 0 {
			defer windows.CloseHandle(v.process)
			if status, err := windows.WaitForSingleObject(v.process, 5000); err != nil || status != windows.WAIT_OBJECT_0 {
				t.Errorf("等待测试 WebView2 退出：状态 %d，错误 %v", status, err)
			}
		}
	}

	for _, tc := range []struct {
		name    string
		guarded bool
	}{
		{name: "guarded", guarded: true},
		{name: "control", guarded: false},
	} {
		v, err := start(tc.name, tc.guarded)
		if err != nil {
			stop(v)
			t.Fatalf("%s：准备失败：%v", tc.name, err)
		}
		want := int32(0)
		if tc.guarded {
			want = 1
		}
		select {
		case got := <-v.observed:
			if got != want {
				t.Errorf("%s：观察处理器读到 Cancel = %d，期望 %d", tc.name, got, want)
			}
		case <-time.After(30 * time.Second):
			// 阳性对照缺位：事件根本没发生，上面的断言什么都没验证
			t.Fatalf("%s：30s 内没有等到 DownloadStarting（探针没触发下载）", tc.name)
		}
		stop(v)
	}
}
