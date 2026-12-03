package main

// 应用状态与窗口：脏标记、应用配置（open mode）、多窗口与资源管理器定位。

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/appconfig"
	"datalens/internal/clipboard"
	"datalens/internal/launchargs"
	"datalens/internal/shellexec"
)

func (a *App) SetDirty(ctx context.Context, dirty bool) {
	if st := stateForCaller(a.winReg, ctx); st != nil {
		st.SetDirty(dirty)
	}
}

// SetAIRunning：前端在 AI 回合开始/结束时同步（关窗二次确认依据，见 beforeCloseWindow）。
func (a *App) SetAIRunning(ctx context.Context, running bool) {
	if st := stateForCaller(a.winReg, ctx); st != nil {
		st.SetAIRunning(running)
	}
}

// SetWindowCollapsed：浮窗前端在「收起/展开」时同步。收起态的窗口高度只是
// 标题栏高度，不能当成用户偏好的窗口尺寸写进几何记忆。
func (a *App) SetWindowCollapsed(ctx context.Context, collapsed bool) {
	if st := stateForCaller(a.winReg, ctx); st != nil {
		st.SetCollapsed(collapsed)
	}
}

// WindowList 列出全部存活窗口（quick-switch「窗口」层用）。
// title/位置在 Go 侧拿不到读取口，标识用窗口名 + 形态 + 工作区。
// IsWorkspaceOpen 查询某工作区是否已被其他窗口打开（恢复路径防双开用）。
func (a *App) IsWorkspaceOpen(ctx context.Context, dir string) bool {
	return a.winReg.FindByWorkspace(strings.TrimSpace(dir), callerWindowName(ctx)) != nil
}

func (a *App) WindowList(ctx context.Context) []map[string]string {
	self := callerWindowName(ctx)
	out := make([]map[string]string, 0, 4)
	for _, st := range a.winReg.List() {
		item := map[string]string{
			"name": st.Name(),
			"mode": string(st.Startup().Mode),
			"self": "",
		}
		if st.Name() == self {
			item["self"] = "1"
		}
		if ws := st.Workspace(); ws != "" {
			item["workspace"] = ws
		}
		out = append(out, item)
	}
	return out
}

// WindowFocusByName 前置并聚焦指定窗口（切换器跳转用）；窗口不存在返回 false。
func (a *App) WindowFocusByName(ctx context.Context, name string) (bool, error) {
	st := a.winReg.Get(strings.TrimSpace(name))
	if st == nil || st.Window() == nil {
		return false, nil
	}
	activateWindow(st.Window())
	return true, nil
}

// uniqueIDForLaunch：P2 起所有模式共用同一单实例锁——第二个进程一律转发给
// 已运行实例，由 secondInstance 决定开主窗口 / 浮窗 / 调试控制台。
// CADT_UNIQUE_ID 可覆盖（并行测试/便携多配置隔离用），默认值与原单实例 ID 一致。
func uniqueIDForLaunch() string {
	if v := strings.TrimSpace(os.Getenv("CADT_UNIQUE_ID")); v != "" {
		return v
	}
	return "cadt-datalens-7f3a9c21"
}

func (a *App) GetOpenMode() string {
	return appconfig.OpenMode()
}

func (a *App) GetAppVersion() string {
	return appVersion
}

func (a *App) SetOpenMode(mode string) error {
	if mode != "window" {
		mode = "tab"
	}
	cfg := appconfig.Read()
	cfg.OpenMode = mode
	return appconfig.Save(cfg)
}

func (a *App) OpenNewWindow() error {
	a.openMainWindow(windowSpec{})
	return nil
}

// OpenHarnessWindow 新建一个 harness 窗口：不绑定工作区、不恢复上次环境，
// AI 面板里的每个会话各自带着自己的作用域根（未绑定的用会话沙盒）。
// 与命令行 `--harness` 等价——菜单 / 命令面板走这里（那条路只有启动期可用，
// 且需要绕开单实例转发，对普通用户不友好）。
func (a *App) OpenHarnessWindow() error {
	a.openMainWindow(windowSpec{Harness: true})
	return nil
}

// OpenDirInNewWindow 在独立新窗口打开目录（一目录一窗口）。
func (a *App) OpenDirInNewWindow(dir string) error {
	dir, err := validateWindowDir(dir)
	if err != nil {
		return err
	}
	a.openMainWindow(windowSpec{
		Workspace: dir,
		Targets:   []launchargs.OpenTarget{{Path: dir}},
	})
	return nil
}

// OpenWorkspaceForConversation 软切换：另开窗口打开目标工作区，并把目标 AI 会话 id
// 传给新窗口（新窗口启动后恢复工作区环境并选中该会话）。
func (a *App) OpenWorkspaceForConversation(dir string, sessionID string) error {
	dir, err := validateWindowDir(dir)
	if err != nil {
		return err
	}
	a.openMainWindow(windowSpec{
		Workspace: dir,
		Targets:   []launchargs.OpenTarget{{Path: dir}},
		SessionID: sessionID,
	})
	return nil
}

// validateWindowDir 校验「打开窗口」的目录参数（空/不存在/不是目录都报错）。
func validateWindowDir(dir string) (string, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return "", fmt.Errorf("目录为空")
	}
	info, err := os.Stat(dir)
	if err != nil {
		return "", fmt.Errorf("目录不存在：%s", dir)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("不是目录：%s", dir)
	}
	return dir, nil
}

func (a *App) ShowInFolder(path string) error {
	if strings.TrimSpace(path) == "" {
		return fmt.Errorf("没有文件路径")
	}
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("路径不存在：%s", path)
	}
	// 平台 glue（explorer.exe / 防黑窗 / 路径归一）全在 internal/shellexec，根壳只做参数校验。
	return shellexec.RevealInFolder(path, info.IsDir())
}

// OpenWithDefaultApp 用系统默认关联程序打开文件或目录（右键「用默认应用打开」）。
// 路径先校验存在性：ShellExecute 对不存在的路径只会给出含糊的错误码。
func (a *App) OpenWithDefaultApp(path string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return fmt.Errorf("没有文件路径")
	}
	if _, err := os.Stat(path); err != nil {
		return fmt.Errorf("路径不存在：%s", path)
	}
	return shellexec.Open(filepath.Clean(path))
}

func (a *App) CopyText(text string) error {
	return clipboardSetText(text)
}

func (a *App) GetClipboardText() (string, error) {
	return clipboardGetText()
}

// GetClipboardImage 把剪贴板里的图片读成 PNG data URL（空串表示没有图片）。
// 编辑器/AI 输入框的右键菜单「粘贴」拿不到 paste 事件，只能由后端回读系统剪贴板。
func (a *App) GetClipboardImage() (string, error) {
	return clipboard.ImageDataURL()
}

// CopyFilesToClipboard 把文件/目录列表写进系统剪贴板（CF_HDROP + Preferred DropEffect），
// 资源管理器、微信、邮件客户端、IDE 等吃文件剪贴板的程序可以直接粘贴；
// cut 为真时标记为移动（DROPEFFECT_MOVE），目标程序粘贴即移动、原位置消失。
// 只写剪贴板不动文件：剪切语义延迟到目标处粘贴才生效。
func (a *App) CopyFilesToClipboard(paths []string, cut bool) error {
	return clipboard.SetFiles(paths, cut)
}

// ReadClipboardFiles 读系统剪贴板里当前的文件列表（资源管理器复制/剪切过来的），供文件树粘贴。
// 没有文件时返回空列表且不报错；Missing 是列出但已不存在的条数（这些不进 Entries）。
func (a *App) ReadClipboardFiles() (clipboard.ClipboardFiles, error) {
	return clipboard.Files()
}

// OpenInNewWindows 兼容入口：原「一个文件一个窗口」在 v3 一进程多窗口下会造成
// 同工作区双开（会话/监听/租约按单打开语义设计），2026-11-21 用户裁定禁用——
// 退化为在主窗口以标签页打开（绑定名与前端调用面保留，行为变更）。
func (a *App) OpenInNewWindows(paths []string) error {
	_ = a.SetOpenMode("tab")
	targets := make([]launchargs.OpenTarget, 0, len(paths))
	for _, p := range paths {
		if strings.TrimSpace(p) == "" {
			continue
		}
		targets = append(targets, launchargs.OpenTarget{Path: p})
	}
	if len(targets) == 0 {
		return nil
	}
	if st := a.winReg.Primary(); st != nil {
		deliverOpenTargets(st, openTargetsAny(targets))
		return nil
	}
	// 没有存活主窗口：开一个新窗口承载（此时不存在双开）
	a.openMainWindow(windowSpec{Targets: targets})
	return nil
}

func (a *App) SetWindowBg(ctx context.Context, r, g, b int) {
	clamp := func(v int) uint8 {
		if v < 0 {
			return 0
		}
		if v > 255 {
			return 255
		}
		return uint8(v)
	}
	w := callerWindow(ctx)
	if w == nil {
		w = currentWindow()
	}
	if w != nil {
		w.SetBackgroundColour(application.NewRGBA(clamp(r), clamp(g), clamp(b), 255))
	}
}
