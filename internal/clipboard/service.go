package clipboard

// service.go：Wails 绑定承载类型。原根 app_window.go 的三个系统剪贴板绑定整体
// 下沉到这里；未导出别名嵌入 main.App 后方法自动进 *App 方法集，前端 FQN 仍是
// main.App.GetClipboardImage / CopyFilesToClipboard / ReadClipboardFiles。
//
// 只放这三个确实要暴露给前端的方法；文本剪贴板（CopyText / GetClipboardText）
// 仍走根包的 Wails 运行时适配，不在这里。CF_HDROP / Preferred DropEffect 的
// 字节拼装与 Win32 调用留在 clipboard_files*.go / clipboard_image*.go。

// Service 是系统剪贴板图片与文件列表的绑定承载类型，无状态——零值可用。
type Service struct{}

// GetClipboardImage 把剪贴板里的图片读成 PNG data URL（空串表示没有图片）。
// 编辑器 / AI 输入框的右键「粘贴」拿不到 paste 事件，只能由后端回读系统剪贴板。
func (Service) GetClipboardImage() (string, error) {
	return ImageDataURL()
}

// CopyFilesToClipboard 把文件 / 目录列表写进系统剪贴板（CF_HDROP + Preferred DropEffect），
// 资源管理器、微信、邮件客户端、IDE 等吃文件剪贴板的程序可以直接粘贴；
// cut 为真时标记为移动（DROPEFFECT_MOVE），目标程序粘贴即移动、原位置消失。
// 只写剪贴板不动文件：剪切语义延迟到目标处粘贴才生效。
func (Service) CopyFilesToClipboard(paths []string, cut bool) error {
	return SetFiles(paths, cut)
}

// ReadClipboardFiles 读系统剪贴板里当前的文件列表（资源管理器复制 / 剪切过来的），
// 供文件树粘贴。没有文件时返回空列表且不报错；Missing 是列出但已不存在的条数。
func (Service) ReadClipboardFiles() (ClipboardFiles, error) {
	return Files()
}
