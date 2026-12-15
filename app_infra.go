package main

// app_infra.go：应用级基础设施——应用数据目录约定 + 日志绑定。
//
// 由 appdata.go + logging.go 合并而来：两者都是应用级
// 基础设施，logging.go 本就 import appdata（OpenLogDir 的 ErrNoRoot），放一起减少
// 一个文件且依赖更直观。路径拼装实现已下沉 internal/appdata，日志引擎在
// internal/applog，这里只保留 main 包内的旧名与绑定壳。

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"datalens/internal/appconfig"
	"datalens/internal/appdata"
	"datalens/internal/applog"
	"datalens/internal/crashrecovery"
	"datalens/internal/onboarding"
	"datalens/internal/storage"
)

// 应用数据统一存放在 %APPDATA%\CandySweet\CaDt-DataLens 下：
//
//	config.json  后端配置（打开方式、插件目录模式、禁用插件）
//	onboarding.json  首次启动向导的完成记录（done / mode / at）
//	WebView2\    WebView2 用户数据，localStorage 里的界面设置保存在这里
//	plugins\     插件目录（设置里选择"应用数据目录"时）
//
// ==================== 应用数据目录（原 appdata.go）====================

func appDataRootAt(configDir string) string { return appdata.RootAt(configDir) }

func appDataRoot() string { return appdata.Root() }

func webviewDataPath() string {
	// 临时调试辅助：CADT_WEBVIEW_DATA_DIR 指定独立 WebView2 用户数据目录，
	// 让调试实例不与正在运行的正式实例共享浏览器进程（仅供自动化排查用）
	if v := strings.TrimSpace(os.Getenv("CADT_WEBVIEW_DATA_DIR")); v != "" {
		return v
	}
	root := appDataRoot()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "WebView2")
}

// ensureAppDataDir 在 WebView2 启动前创建统一根目录，避免子目录创建失败。
func ensureAppDataDir() {
	root := appDataRoot()
	if root == "" {
		return
	}
	// 建不出来不能静默：启动期不报，后面会变成 WebView2 初始化的不透明失败。
	if err := os.MkdirAll(root, 0o755); err != nil {
		writeAppLog("warn", "创建应用数据目录失败（"+root+"）："+err.Error())
	}
}

// ==================== 日志（原 logging.go）====================

// writeAppLog 供各 internal 包的 Logf 钩子直接引用。
var writeAppLog = applog.Write

// ==================== 崩溃自愈的宿主侧能力（注入 internal/crashrecovery）====================

// preserveCrashedLog 把上次崩溃会话的运行日志归档到 appdata/crash/ 并记录结果。
// 源文件不存在属正常（上次会话没留日志 / 已被手动删掉），静默跳过；其他失败只记一条
// 警告——自愈本身不受影响，且 app-logs 已不在清理范围内，现场仍在原位可人工取。
// 经 crashrecovery.Deps.ArchiveCrashLog 注入（归档依赖 applog，属宿主能力）。
func preserveCrashedLog(src string) {
	if src == "" {
		return
	}
	kept, err := applog.PreserveCrashedLog(src)
	switch {
	case err == nil:
		writeAppLog("warn", "崩溃现场日志已归档：%s", kept)
	case errors.Is(err, os.ErrNotExist):
		writeAppLog("warn", "崩溃现场日志已不存在（%s），本次无法留下堆栈", src)
	default:
		writeAppLog("warn", "崩溃现场日志归档失败：%v（原文件仍在 %s，可人工取）", err, src)
	}
}

// crashCleanReport 把 storage.ClearReport 折叠成 crashrecovery.CleanReport：
// 窄依赖不新增引擎间跨域边（crashrecovery 不 import storage），清理回执由宿主翻译。
func crashCleanReport(report storage.ClearReport) crashrecovery.CleanReport {
	out := crashrecovery.CleanReport{
		Freed:     report.Freed,
		Succeeded: report.Succeeded,
		Scheduled: len(report.Scheduled),
		Failed:    report.Failed,
	}
	for _, r := range report.Results {
		if r.Reason != "" {
			out.Issues = append(out.Issues, crashrecovery.CleanIssue{Label: r.Label, Reason: r.Reason})
		}
	}
	return out
}

// LogFrontend 接收前端日志；错误与警告始终记录，info/debug 仅在开发者模式下记录。
func (a *App) LogFrontend(level, message string) {
	tag := strings.ToLower(strings.TrimSpace(level))
	switch tag {
	case "error", "warn", "info", "debug":
	case "warning":
		tag = "warn"
	default:
		tag = "info"
	}
	if (tag == "info" || tag == "debug") && !applog.DevMode() {
		return
	}
	message = strings.TrimSpace(message)
	if message == "" {
		return
	}
	writeAppLog(tag, "%s", message)
}

// ==================== 首次启动向导（onboarding.json）====================
//
// 状态存独立文件而不是 config.json：它是「运行记录」不是「用户配置」，混进
// config.json 会被设置页的整份覆盖写抹掉（Save 是整体覆盖）。
// 判定只有一条：Done 为假（含文件缺失 / 损坏）就弹，详见 internal/onboarding。

// GetOnboarding 返回向导完成状态，前端启动时读它决定弹不弹。
func (a *App) GetOnboarding() onboarding.State {
	return onboarding.Read()
}

// SetOnboarding 记录向导已完成（含跳过）+ 所选模式；mode 非法值归一为空串。
func (a *App) SetOnboarding(mode string) error {
	return onboarding.MarkDone(mode)
}

func (a *App) GetDeveloperMode() bool {
	return applog.DevMode()
}

func (a *App) SetDeveloperMode(enabled bool) error {
	a.settingsMu.Lock()
	err := appconfig.Update(func(c *appconfig.Config) { c.DeveloperMode = enabled })
	if err == nil {
		applog.SetDevMode(enabled)
	}
	a.settingsMu.Unlock()
	if err != nil {
		return err
	}
	writeAppLog("info", "开发者模式：%s", applog.OnOff(enabled))
	return nil
}

func (a *App) GetLogPath() string {
	return applog.FilePath()
}

// GetAppDataDir 返回应用数据根目录（Markdown 粘贴图片落盘到 AppData 等场景用）。
func (a *App) GetAppDataDir() string {
	return appDataRoot()
}

func (a *App) OpenLogDir() error {
	dir := applog.Dir()
	if dir == "" {
		return appdata.ErrNoRoot
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("无法创建日志目录：%w", err)
	}
	return a.ShowInFolder(dir)
}
