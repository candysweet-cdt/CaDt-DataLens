//go:build windows

package browser

// browser_download_windows.go：WebView2「下载一律取消」闸，隐藏式浏览器与应用窗口共用。
//
// 不挂 DownloadStarting 处理器时，带 Content-Disposition: attachment 的响应会默认落到用户的下载目录
// （阶段 0 实测）。隐藏实例在创建时挂（hiddenAttachGuards）；应用自己的 Wails 窗口由根壳经
// GuardDownloads 挂（platform_windows.go 的 attachDownloadGuard）。两处用的是同一个处理器构造，
// 「取消一次下载」只在这里定义一次。

import (
	"errors"
	"fmt"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
)

// newDownloadCancelHandler 造「一律取消」的 DownloadStarting 处理器并登记保活，引用由调用方归还。
// onCancel 在置完 Cancel 之后回调，可空。
func newDownloadCancelHandler(logf func(level, format string, args ...any), onCancel func()) *browserEventHandler {
	return newBrowserEventHandler(wvIIDDownloadStartingEventHandler, logf, func(_, args uintptr) {
		if args == 0 {
			return
		}
		_ = wvSlotPutBool(unsafe.Pointer(args), wvDownloadStartingSlotPutCancel, true)
		if onCancel != nil {
			onCancel()
		}
	})
}

// browserDownloadGuards 记录已挂闸的 Chromium 实例，值是挂上去的处理器。
//
// 键是 Go 指针而不是 uintptr：map 持有它，这个实例的地址就不会被回收后的新对象复用，幂等判断才可靠
// （Wails 在浏览器进程崩溃后会换出一个新实例，新实例必须重新挂）。条目只增不删，理由见 GuardDownloads。
var browserDownloadGuards = map[*edge.Chromium]*browserEventHandler{}

// GuardDownloads 给一个 WebView2 封装实例挂下载闸：此后这个核心上的每一次下载在开始前就被取消，
// 不会写进用户的下载目录。同一个实例重复调用是空操作，换了一个实例就要再调一次。
//
// 调用约束：
//   - 必须在创建该 WebView2 的 UI 线程上调用，且按串行调用设计（里面是 COM 调用）。
//   - 控制器尚未就绪或登记失败时返回错误，不留半挂状态，调用方稍后重试即可。
//   - 没有「解除」：原生侧在核心存活期间一直握着处理器的地址，而核心何时销毁没有回调可挂。
//     处理器与这里的条目因此留到进程结束（每个窗口实例约 200 字节）。提前放手才是真正的风险——
//     核心销毁时迟到的 Release 会踩到已回收的 Go 对象。
func GuardDownloads(ch *edge.Chromium, logf func(level, format string, args ...any)) error {
	if ch == nil {
		return errors.New("chromium 为空")
	}
	browserHandlerMu.Lock()
	_, guarded := browserDownloadGuards[ch]
	browserHandlerMu.Unlock()
	if guarded {
		return nil
	}
	ctrl := ch.GetController()
	if ctrl == nil {
		return errors.New("WebView2 控制器未就绪")
	}
	wv, err := ctrl.GetCoreWebView2()
	if err != nil {
		return fmt.Errorf("取 WebView2 核心失败：%w", err)
	}
	// GetCoreWebView2 与 wvAddDownloadCancel 里的 QueryInterface 各拿了一份接口引用，挂完就还。
	defer wvRelease(unsafe.Pointer(wv))
	h := newDownloadCancelHandler(logf, func() {
		if logf != nil {
			logf("warn", "已取消一次下载")
		}
	})
	if err := wvAddDownloadCancel(wv, h); err != nil {
		return fmt.Errorf("挂下载闸：%w", err)
	}
	browserHandlerMu.Lock()
	browserDownloadGuards[ch] = h
	browserHandlerMu.Unlock()
	return nil
}
