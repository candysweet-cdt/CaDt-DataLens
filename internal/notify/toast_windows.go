//go:build windows

// Windows 通知发送与点击激活。发送走系统自带的独立进程，
// 避免 WinRT 通知管理器的原生访问冲突终止桌面应用。
package notify

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"time"
	"unsafe"

	"git.sr.ht/~jackmordaunt/go-toast/v2/wintoast"
	"golang.org/x/sys/windows"
)

// 只复用库的点击激活对象。原先每次 Push 都会重新注册类工厂，
// 并进入本次发生访问冲突的 notifications.GetDefault。
func serveToastActivation(ctx context.Context, deps Deps) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// S_FALSE 表示本线程已初始化，同样需要配对 CoUninitialize。
	if err := windows.CoInitializeEx(0, windows.COINIT_MULTITHREADED); err != nil && err != syscall.Errno(1) {
		deps.logf("warn", "通知点击 COM 初始化失败：%v", err)
		return
	}
	defer windows.CoUninitialize()

	ole := windows.NewLazySystemDLL("ole32.dll")
	register := ole.NewProc("CoRegisterClassObject")
	revoke := ole.NewProc("CoRevokeClassObject")
	const multipleUse = 1 // REGCLS_MULTIPLEUSE
	var cookie uint32
	hr, _, _ := register.Call(
		uintptr(unsafe.Pointer(wintoast.GUID_ImplNotificationActivationCallback)),
		uintptr(unsafe.Pointer(wintoast.ClassFactory)),
		windows.CLSCTX_LOCAL_SERVER, multipleUse, uintptr(unsafe.Pointer(&cookie)),
	)
	if hr != 0 {
		deps.logf("warn", "注册通知点击回调失败：HRESULT=%#x", uint32(hr))
		return
	}
	<-ctx.Done()
	revoke.Call(uintptr(cookie))
}

type toastDocument struct {
	XMLName             xml.Name `xml:"toast"`
	ActivationArguments string   `xml:"launch,attr,omitempty"`
	Binding             struct {
		Template string   `xml:"template,attr"`
		Text     []string `xml:"text"`
	} `xml:"visual>binding"`
	Audio struct {
		Silent bool `xml:"silent,attr"`
	} `xml:"audio"`
}

// 命令固定。标题、正文、点击参数全部经 XML 编码后从 stdin 读取，
// 既不拼进 PowerShell 代码，也不在命令行或临时文件里暴露消息内容。
const toastScript = `
$ErrorActionPreference = 'Stop'
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$doc = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]::new()
$doc.LoadXml($reader.ReadToEnd())
$toast = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($doc)
$sender = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]::CreateToastNotifier('` + toastAppID + `')
$sender.Show($toast)
`

// 同一时间只启动一个发送进程，等待和投递共用超时预算。
var toastSendSlot = make(chan struct{}, 1)

func sendToast(doc toastDocument) error {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	select {
	case toastSendSlot <- struct{}{}:
		defer func() { <-toastSendSlot }()
	case <-ctx.Done():
		return ctx.Err()
	}
	cmd, err := toastCommand(ctx, doc)
	if err != nil {
		return err
	}
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("Windows 通知子进程：%w", err)
	}
	return nil
}

func toastCommand(ctx context.Context, doc toastDocument) (*exec.Cmd, error) {
	data, err := xml.Marshal(doc)
	if err != nil {
		return nil, err
	}
	systemDir, err := windows.GetSystemDirectory()
	if err != nil {
		return nil, err
	}
	exe := filepath.Join(systemDir, "WindowsPowerShell", "v1.0", "powershell.exe")
	cmd := exec.CommandContext(ctx, exe, "-NoProfile", "-NoLogo", "-NonInteractive", "-Command", toastScript)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.Stdin = bytes.NewReader(data)
	return cmd, nil
}
