//go:build windows

package browser

import (
	"runtime"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func handlerLive(ptr uintptr) bool {
	browserHandlerMu.Lock()
	_, ok := browserHandlerLive[ptr]
	browserHandlerMu.Unlock()
	return ok
}

// 超时返回后仍可能收到原生回调，Invoke 返回之后 WebView2 还要归还引用。
func TestCDPHandlerRetainedUntilNativeRelease(t *testing.T) {
	h := newBrowserCDPHandler()
	ptr := uintptr(unsafe.Pointer(h))
	if !handlerLive(ptr) {
		t.Fatal("handler 创建后未登记：超时路径上会被 GC 回收")
	}
	var unknown uintptr
	hr, _, _ := syscall.SyscallN(h.vtbl.queryInterface, ptr, uintptr(unsafe.Pointer(&browserIUnknownGUID)), uintptr(unsafe.Pointer(&unknown)))
	if hr != 0 || unknown != ptr {
		t.Fatalf("QueryInterface(IUnknown) = 0x%x, 0x%x，期望 S_OK 与同一指针", hr, unknown)
	}
	if refs, _, _ := syscall.SyscallN(h.vtbl.release, unknown); refs != 1 {
		t.Fatalf("释放 IUnknown 引用后引用数 = %d，期望 1", refs)
	}
	if refs, _, _ := syscall.SyscallN(h.vtbl.addRef, ptr); refs != 2 {
		t.Fatalf("WebView2 保留回调后引用数 = %d，期望 2", refs)
	}
	if refs, _, _ := syscall.SyscallN(h.vtbl.release, ptr); refs != 1 {
		t.Fatalf("提交方释放引用后引用数 = %d，期望 1", refs)
	}
	browserCDPInvoke(ptr, 0, 0)
	if !handlerLive(ptr) {
		t.Fatal("Invoke 提前解除登记，WebView2 仍持有回调引用")
	}
	if atomic.LoadUint32(&h.done) != 1 {
		t.Fatal("done 标志未置位")
	}
	select {
	case r := <-h.resultCh:
		if r.errCode != 0 {
			t.Fatalf("errCode = %d，期望 0", r.errCode)
		}
	default:
		t.Fatal("回调结果未入队")
	}
	if refs, _, _ := syscall.SyscallN(h.vtbl.release, ptr); refs != 0 || handlerLive(ptr) {
		t.Fatalf("WebView2 释放最后一个引用后登记未清理，引用数 = %d", refs)
	}
}

func TestCaptureHandlerRetainedUntilNativeRelease(t *testing.T) {
	h := newBrowserCaptureHandler()
	ptr := uintptr(unsafe.Pointer(h))
	if !handlerLive(ptr) {
		t.Fatal("截图 handler 创建后未登记")
	}
	syscall.SyscallN(h.vtbl.addRef, ptr)
	syscall.SyscallN(h.vtbl.release, ptr) // 提交方在等待结果之前交还引用
	browserCaptureInvoke(ptr, 0x80004004)
	if !handlerLive(ptr) {
		t.Fatal("截图回调在原生引用释放前解除登记")
	}
	if atomic.LoadUint32(&h.done) != 1 {
		t.Fatal("done 标志未置位")
	}
	if h.errCode != 0x80004004 {
		t.Fatalf("errCode = %#x，期望透传 0x80004004", h.errCode)
	}
	if refs, _, _ := syscall.SyscallN(h.vtbl.release, ptr); refs != 0 || handlerLive(ptr) {
		t.Fatalf("截图原生引用释放后登记未清理，引用数 = %d", refs)
	}
}

// TestCDPHandlerInvokeTwiceNoBlock：重复派发只留第一份结果，且不阻塞原生回调。
func TestCDPHandlerInvokeTwiceNoBlock(t *testing.T) {
	h := newBrowserCDPHandler()
	ptr := uintptr(unsafe.Pointer(h))
	defer syscall.SyscallN(h.vtbl.release, ptr)
	browserCDPInvoke(ptr, 0, 0)
	browserCDPInvoke(ptr, 0, 0)
	if n := len(h.resultCh); n != 1 {
		t.Fatalf("resultCh 长度 = %d，期望 1（重复结果丢弃）", n)
	}
}

func TestStreamReadAllReturnsFailedHRESULT(t *testing.T) {
	const eFail = 0x80004005
	var vtbl wvRawVtbl
	vtbl[3] = syscall.NewCallback(func(_, _, _, _ uintptr) uintptr { return eFail })
	stream := &wvRaw{vtbl: &vtbl}
	_, err := streamReadAll(uintptr(unsafe.Pointer(stream)))
	runtime.KeepAlive(stream)
	if err == nil {
		t.Fatal("IStream::Read 返回 E_FAIL，应将失败 HRESULT 回传")
	}
}

// TestCaptureScreenshotNilWebview：句柄为空必须返回错误而不是空指针解引用。
// wvProc 里是 (*wvRaw)(unsafe.Pointer(wv)).vtbl[slot]，wv=nil 就是直接 panic，
// 而这条路径跑在宿主线程任务里、外面没有 guardCallback，panic 会带走整个进程。
func TestCaptureScreenshotNilWebview(t *testing.T) {
	if _, err := wvCaptureScreenshot(nil, time.Second); err == nil {
		t.Fatal("webview 为 nil 时应返回错误")
	}
}
