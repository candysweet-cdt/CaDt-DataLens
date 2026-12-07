package shellexec

// service.go：Wails 绑定承载类型。原根 app_window.go 里的「参数校验 + 平台转发」
// 整体下沉到这里；未导出别名嵌入 main.App 后方法自动进 *App 方法集，
// 前端 FQN 仍是 main.App.ShowInFolder / main.App.OpenWithDefaultApp。
//
// Service 只有这两个确实要暴露给前端的方法；平台实现（explorer.exe / ShellExecuteW）
// 留在 *_windows.go / *_other.go 成对文件里，本文件保持平台无关。

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Service 是资源管理器定位与默认应用打开的绑定承载类型，无状态——零值可用，
// 插件的资源管理器定位回调用的就是零值 App 提升上来的方法。
type Service struct{}

// ShowInFolder 在系统文件管理器里打开目录，或在其中选中文件（右键「在文件夹中显示」）。
// 空串 / 不存在的路径在调用平台实现前就报错；错误文案与下沉前逐字一致。
func (Service) ShowInFolder(path string) error {
	if strings.TrimSpace(path) == "" {
		return fmt.Errorf("没有文件路径")
	}
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("路径不存在：%s", path)
	}
	// 路径归一（正斜杠 → Windows 原生分隔符）与 explorer.exe 的 /select, 参数
	// 全在 RevealInFolder 里，这里只把「是目录还是文件」的事实交给它。
	return RevealInFolder(path, info.IsDir())
}

// OpenWithDefaultApp 用系统默认关联程序打开文件或目录（右键「用默认应用打开」）。
// 路径先 trim 再校验存在性：ShellExecute 对不存在的路径只会给出含糊的错误码；
// filepath.Clean 交给平台实现前归一，保留原有的路径处理语义。
func (Service) OpenWithDefaultApp(path string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return fmt.Errorf("没有文件路径")
	}
	if _, err := os.Stat(path); err != nil {
		return fmt.Errorf("路径不存在：%s", path)
	}
	return Open(filepath.Clean(path))
}
