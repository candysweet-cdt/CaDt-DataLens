package main

// host.go：Wails v3 运行时兼容层 + 各引擎的宿主注入（init 阶段一次性接线）。
//
// 由两个文件合并而来（2026-11-29 保守档收口）：
//   - host_wails.go：根壳其它文件只依赖这里的应用/主窗口/事件/剪贴板/退出动作。
//     P2 起多窗口共享一个 App 服务实例，窗口级状态经 window_host.go 的 windowState 归属。
//   - host_wiring.go：各引擎包的 deps 注入（原本是每域一个 `*_app.go`）。
//
// **init 顺序纪律**：Go 的 init 先按文件名字典序、同一文件内按声明顺序。
// 本文件（h）晚于 `embed_assets.go`（e，desktop MCP 注入点）——那边注入的
// mcp.PrepareServer 闭包读取 mcp.Logf，刻意写成转发闭包而不是取函数值，
// 就是为了避免捕获本文件赋值之前的 nil（2026-11-23 审查 M3）。新增接线时同样
// 不要在同包 init 之间取函数值快照，一律转发。

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/activity"
	"datalens/internal/aicatalog"
	"datalens/internal/aichat"
	"datalens/internal/aiconfig"
	"datalens/internal/aigen"
	"datalens/internal/aigroups"
	"datalens/internal/aischedule"
	"datalens/internal/aitransport"
	"datalens/internal/aiusage"
	"datalens/internal/appconfig"
	"datalens/internal/applog"
	"datalens/internal/browser"
	"datalens/internal/cognition"
	"datalens/internal/dbclient"
	"datalens/internal/debugconsole"
	"datalens/internal/envvars"
	"datalens/internal/fileio"
	"datalens/internal/fsops"
	"datalens/internal/gitinfo"
	"datalens/internal/httpclient"
	"datalens/internal/mcp"
	"datalens/internal/memo"
	"datalens/internal/notify"
	"datalens/internal/orchestration"
	"datalens/internal/patch"
	"datalens/internal/plugins"
	"datalens/internal/reading"
	"datalens/internal/run"
	"datalens/internal/sessionindex"
	"datalens/internal/sessionstore"
	"datalens/internal/storage"
	"datalens/internal/structuredir"
	"datalens/internal/usagestats"
	"datalens/internal/watch"
	"datalens/internal/wipeguard"
)

// ---- Wails 运行时兼容层（原 host_wails.go）----

var (
	wailsApp *application.App
	mainWin  *application.WebviewWindow
	winMu    sync.RWMutex
)

// ServiceStartup 实现 v3 的 ServiceStartup 接口，等价 v2 的 OnStartup。
func (a *App) ServiceStartup(ctx context.Context, _ application.ServiceOptions) error {
	a.startup(ctx)
	return nil
}

// setMainWindow 记录「主窗口」指针（托盘恢复、第二实例默认投递目标）。
func setMainWindow(w *application.WebviewWindow) {
	winMu.Lock()
	mainWin = w
	winMu.Unlock()
}

func currentWindow() *application.WebviewWindow {
	winMu.RLock()
	defer winMu.RUnlock()
	return mainWin
}

// emitAppEvent 是 v2 runtime.EventsEmit 在 v3 的替代：应用级广播，
// 前端桥接层按 sender/业务 key 过滤（见 wails-v3-event-filtering.md）。
func emitAppEvent(name string, data ...any) {
	if wailsApp == nil {
		return
	}
	wailsApp.Event.Emit(name, data...)
}

// emitWindowEventTo 用指定窗口对象发射：v3 会给 CustomEvent 填 sender（窗口名），
// 前端桥接层据此把控制命令只交给目标窗口（window.EmitEvent 本身仍是广播）。
func emitWindowEventTo(w *application.WebviewWindow, name string, data ...any) {
	if w == nil {
		emitAppEvent(name, data...)
		return
	}
	w.EmitEvent(name, data...)
}

// showMainWindow 显示主窗口并把最小化的窗口恢复回来（托盘恢复 / 第二实例前置）。
func showMainWindow() {
	w := currentWindow()
	if w == nil {
		return
	}
	w.Show()
	if w.IsMinimised() {
		w.UnMinimise()
	}
}

func quitApp() {
	if wailsApp != nil {
		wailsApp.Quit()
	}
}

func clipboardSetText(text string) error {
	if wailsApp == nil {
		return fmt.Errorf("应用尚未启动")
	}
	wailsApp.Clipboard.SetText(text)
	return nil
}

func clipboardGetText() (string, error) {
	if wailsApp == nil {
		return "", fmt.Errorf("应用尚未启动")
	}
	text, _ := wailsApp.Clipboard.Text()
	return text, nil
}

// ---- 各引擎宿主注入（原 host_wiring.go）----

func init() {
	// ---- 多会话编排（internal/orchestration）----
	// 状态真源落 <appdata>/orchestrations；事件经应用广播、前端按 payload.root 过滤。
	// supervisor 的 session_gone 只查会话目录是否存在，不向 UI 询问“还在跑吗”。
	notifier := &notify.Notifier{}
	orchestration.Configure(appDataRoot(), orchestration.Deps{
		Emit: func(event string, payload any) { emitAppEvent(event, payload) },
		Notify: func(title, body, payload string) {
			_ = notifier.NotifySystemToast(title, body, payload, false)
		},
		SessionExists: sessionstore.SessionExists,
		WorkspaceAvailable: func(workspace string) bool {
			key := pathKeyForCompare(workspace)
			if key == "" {
				return false
			}
			for _, st := range winReg.List() {
				if st.Startup().Mode != windowModeMain || st.Window() == nil {
					continue
				}
				// 多工作区 harness 主窗口按设计不绑定单一目录（Workspace 恒空），
				// 但会话可以在任一已打开仓库里发起编排；派发事件按当前聚焦根投递。
				if st.Workspace() == "" || pathKeyForCompare(st.Workspace()) == key {
					return true
				}
			}
			return false
		},
		Snapshot: func(workspace string) (orchestration.SnapshotResult, error) {
			res, err := wipeGuardService.Snapshot(workspace)
			if err != nil {
				return orchestration.SnapshotResult{}, err
			}
			return orchestration.SnapshotResult{
				Mode: string(res.Mode), Name: res.Name, Path: res.Path, Files: res.Files,
				Bytes: res.Bytes, Skipped: res.Skipped, Excluded: res.Excluded,
			}, nil
		},
		SessionTokens: func(sessionID string) int64 {
			tokens, _ := usagestats.SessionTokens(sessionID)
			return tokens
		},
		Logf: writeAppLog,
	}, orchestration.CallDeps{
		WorkspaceForCall: func(ctx context.Context) string {
			st := stateForCaller(ctx)
			if st == nil {
				return ""
			}
			return st.Workspace()
		},
		WindowForCall: callerWindowName,
		MainWindowForCall: func(ctx context.Context) bool {
			st := stateForCaller(ctx)
			return st != nil && st.Startup().Mode == windowModeMain
		},
	})

	// ---- AI 传输与对话（internal/aitransport + internal/aichat）----
	// 注入诊断日志、应用版本、日志目录、流看门狗挂载点。
	aitransport.Logf = writeAppLog
	aitransport.Version = appVersion
	aitransport.LogsDir = applog.Dir
	aitransport.AttachWatchdog = aichat.AttachWatchdog
	aichat.Logf = writeAppLog

	// ---- AI 定时任务（internal/aischedule）----
	// 事件推送在 startup 拿到 ctx 后接线（见 app_core.go）。
	aischedule.Logf = writeAppLog

	// ---- 内嵌浏览器（internal/browser）----
	// 只注入日志；窗口解析钩子在平台 glue browser_app_windows.go 里接。
	browser.Logf = writeAppLog

	// ---- AI 群聊存储（internal/aigroups）----
	// 根目录 <appdata>/ai-groups/，方案 docs/finished-plans/ai-group-chat.md §6.5。
	// 群聊不进会话搜索索引（§16.8）、无派生索引钩子——共享对话 JSONL 是唯一真源；
	// 绑定方法由 App 匿名嵌入 *aigroups.GroupStore 提升（app_core.go）。
	aigroups.OwnerForCall = callerWindowName
	aigroups.AppDataDir = appDataRoot

	// ---- 系统通知（internal/notify）----
	// 2026-12-01 补：此前只注入了 OnToastActivation（startup），Logf 漏了，
	// 通知注册/激活失败的诊断日志一直静默丢弃。创建通知前的任何日志都走这里。
	notify.Logf = writeAppLog

	// ---- 阅读模式（internal/reading）----
	// 事件推送在 startup 拿到 ctx 后接线（见 app_core.go）。
	reading.Logf = writeAppLog
	reading.DebugEnabled = func() bool { return applog.DevMode() }

	// ---- 工作区认知索引（internal/cognition）----
	// 写租约的归属窗口名：同进程多窗口下 refcount 会互相放行，按窗口分桶才拦得住
	// 两个窗口同时写同一条卷（sessionstore / memo 同款，见 internal/cognition/lease.go）。
	cognition.OwnerForCall = callerWindowName

	// ---- AI 会话磁盘存储（internal/sessionstore）----
	// 绑定方法随 Service 移入包内，这里只登记应用数据目录与派生索引的标脏钩子。
	sessionstore.AppDataDir = appDataRoot
	sessionstore.OnBodyChange = sessionindex.MarkDirty
	sessionstore.OnMetaChange = sessionindex.UpdateMeta
	sessionstore.OnRemove = sessionindex.Delete
	sessionstore.OnClear = sessionindex.Clear
	// 回合租约的归属窗口名（同进程多窗口跨窗口互斥，2026-11-21 审查遗留）
	sessionstore.OwnerForCall = callerWindowName

	// ---- MCP 客户端（internal/mcp）----
	// 日志、appdata 目录与版本都来自 main 包；图片落地不需要注入——internal/mcp
	// 自带 DefaultImageSaver（%TEMP%/CaDt-DataLens/mcp-images）。
	mcp.Logf = writeAppLog
	mcp.AppDataDir = appDataRoot
	mcp.Version = appVersion

	// ---- 快捷便签 / 会话搜索索引 / 操作留痕 / 使用统计 ----
	// 这四个域的绑定方法已随 Service 嵌入 App（见 app_core.go 的别名），
	// 这里只注入它们需要的应用数据目录、日志与窗口归属。
	memo.SetDeps(memo.Deps{AppDataDir: appDataRoot, OwnerForCall: callerWindowName})
	sessionindex.AppDataDir = appDataRoot
	activity.AppDataDir = appDataRoot
	activity.Logf = writeAppLog
	usagestats.Logf = writeAppLog

	// ---- 接口调试（HTTP 请求发送）----
	// 绑定方法随 Service 嵌入 App（app_core.go 别名）；这里只注入大响应落盘
	// 根目录与诊断日志。注意：调试页要能打 localhost / 内网，刻意不带
	// internal/webtools 的 SSRF 防护（语义相反，见 internal/httpclient 包注释）。
	httpclient.AppDataDir = appDataRoot
	httpclient.Logf = writeAppLog

	// ---- AI 侧的配置与日志注入（绑定方法已随 Service 嵌入 App）----
	aicatalog.AppDataDir = appDataRoot
	aicatalog.Version = appVersion
	aigen.Version = appVersion
	aiusage.Version = appVersion

	// ---- Git 浅集成 ----
	// 切换/检出分支、丢弃改动、清理这类 git 操作会成批删除工作树文件（切走的那个分支
	// 独有的文件），对 watcher 而言与「大范围文件消失」无异——由发起方声明静默，
	// 不做启发式猜测（2026-11-19 举一反三排查工作区防护误报）。
	gitinfo.OnMutateWorktree = func() func() {
		watch.BeginQuiet()
		return watch.EndQuiet
	}

	// ---- 补丁库（internal/patch）----
	// 绑定方法随 Service 嵌入 App（见 app_core.go 别名），这里只注入补丁库的
	// appdata 兜底目录与诊断日志（引擎不 import main）。
	patch.AppDataDir = appDataRoot
	patch.Logf = writeAppLog

	// ---- 插件（internal/plugins）----
	// 绑定方法随 Bindings 嵌入 App（见 app_core.go 别名）；这里注入配置读写、日志与
	// 插件目录模式——配置真源是 appconfig，引擎不 import main。
	plugins.Logf = writeAppLog
	plugins.PluginsPathMode = func() string { return appconfig.Read().PluginsPathMode }
	plugins.SavePluginsPathMode = func(mode string) error {
		cfg := appconfig.Read()
		cfg.PluginsPathMode = mode
		return appconfig.Save(cfg)
	}
	plugins.DisabledPlugins = func() []string { return appconfig.Read().DisabledPlugins }
	plugins.SaveDisabledPlugins = func(ids []string) error {
		cfg := appconfig.Read()
		cfg.DisabledPlugins = ids
		return appconfig.Save(cfg)
	}
	plugins.MarketSource = func() string { return appconfig.Read().DataSource }
	plugins.SaveMarketSource = func(source string) error {
		cfg := appconfig.Read()
		cfg.DataSource = source
		return appconfig.Save(cfg)
	}

	// ---- 开发者工具的宿主注入 ----
	envvars.AppDataDir = appDataRoot
	dbclient.AppDataDir = appDataRoot
	dbclient.Logf = writeAppLog
	// 目录结构导出的保存对话框与写盘是宿主动作（引擎不碰 Wails 与 App）：
	// 对话框走 wailsApp（App 零值也能用，只要 wailsApp 已创建）；写盘走 fileio。
	structuredir.SetDeps(structuredir.Deps{
		SaveFileDialog: func(title, defaultName, filter string) (string, error) {
			return (&App{}).ShowSaveFileDialog(nil, title, defaultName, filter)
		},
		WriteText: func(path, text string) error {
			return (&fileio.Files{}).SaveFile(path, text, "lf", false, "utf-8")
		},
	})
}

// mcpCloseAll 应用退出前全量关闭（总预算 8s）。beforeClose 与 ForceClose 都走这里。
func (a *App) mcpCloseAll() {
	mcp.CloseClient(a.Client)
}

// newPluginsBindings 组装插件绑定承载类型：两个安装对话框与本机定位都是宿主动作
// （引擎不碰 Wails），对话框属主经 ctx 取调用窗口（浮窗置顶时不被压住）。
func newPluginsBindings() *plugins.Bindings {
	return plugins.NewBindings(plugins.BindingsDeps{
		OpenFolderDialog: promptPluginFolderDialog,
		OpenZipDialog:    promptPluginZipDialog,
		ShowInFolder:     func(path string) error { return (&App{}).ShowInFolder(path) },
	})
}

// ---- 存储与清理（internal/storage）----
//
// 原 storage_app.go：引擎在 internal/storage（条目表、体积统计、清除与待清理标记），
// 四个 Storage* 绑定在 internal/storage/bindings.go（随 Service 嵌入 App）。
// 这里只剩宿主侧接线：把宿主知道的位置与删除动作注进去，并在 WebView2 起来之前
// 执行上次排下的待清理项（main.go 调用 applyPendingStorageCleanup）。

var storageService = storage.New(storage.Deps{
	Location:              storageLocation,
	RemoveToRecycleBin:    fsops.RemoveToRecycleBin,
	ActiveBrowserProfiles: browser.ActiveProfileDirs,
	// AI 隔离 worktree 的孤儿判定：从会话 meta 里收「有会话登记」的隔离区路径
	KeepWorktreeNames: registeredWorktreePaths,
	BeforeClear: map[string]func(string) (func(), error){
		// 派生 SQLite 打开状态下删不掉，清除前先释放本进程句柄
		"session-index": func(string) (func(), error) { sessionindex.ResetFiles(); return nil, nil },
		"ai-schedule":   func(string) (func(), error) { aischedule.Close(); return nil, nil },
		"ai-usage":      func(string) (func(), error) { usagestats.Close(); return nil, nil },
		// 多实例：持有写权/回合的资源正在被另一窗口使用时，拒绝清理（见 multi-instance-sync.md）
		"ai-sessions": func(string) (func(), error) { return sessionstore.LockRootForClear() },
		"memo":        func(string) (func(), error) { return memo.LockForClear("global", "") },
		"ws-memo":     func(ws string) (func(), error) { return memo.LockForClear("workspace", ws) },
		// 认知索引卷正被另一窗口 edit 时拒绝清理——卷删在写路径中间，CAS 与租约都救不回来
		"ws-cognition": func(ws string) (func(), error) { return cognition.LockForClear(ws) },
		// wipe-guard 备份根套着 deny-delete ACL：删除前摘掉，删完复位（见下方 wipe-guard 节）
		"wipe-guard": func(string) (func(), error) { return wipeGuardService.PrepareClear() },
	},
})

// registeredWorktreePaths 读全部会话 meta 的 worktree.path（唯一归属凭证；
// _stub 占位会话的 meta 同样参与判定）。读失败按空处理——孤儿判定宁缺勿滥。
func registeredWorktreePaths() []string {
	paths := []string{}
	svc := sessionstore.Service{}
	metas, err := svc.AISessionList()
	if err != nil {
		return paths
	}
	for _, raw := range metas {
		var meta struct {
			Worktree *struct {
				Path string `json:"path"`
			} `json:"worktree"`
		}
		if json.Unmarshal([]byte(raw), &meta) != nil || meta.Worktree == nil {
			continue
		}
		if meta.Worktree.Path != "" {
			paths = append(paths, meta.Worktree.Path)
		}
	}
	return paths
}

// storageLocation 报告应用真正写数据的位置。已有构造函数的全部复用，
// 免得目录名在写入端与清理端各写一遍、改一处就清错地方。
func storageLocation(name string) string {
	switch name {
	case storage.LocAppRoot:
		return appDataRoot()
	case storage.LocScratchDir:
		return os.TempDir()
	case storage.LocWebview:
		return webviewDataPath()
	case storage.LocBrowserProfiles:
		return appDataChild(browser.ProfileRoot)
	case storage.LocRunTemp:
		return run.RunTempRoot()
	case storage.LocAppLogs:
		return applog.Dir()
	case storage.LocDebugConsole:
		return debugconsole.Path()
	case storage.LocSessionIndex:
		return sessionindex.Path()
	case storage.LocScheduleDB:
		return aischedule.Path()
	case storage.LocUsageStats:
		return usagestats.Path()
	case storage.LocModelCatalog:
		return aicatalog.Path()
	case storage.LocActivity:
		return activity.Dir()
	case storage.LocAISessions:
		return appDataChild(sessionstore.SessionsDirName)
	case storage.LocAIGroups:
		return appDataChild(aigroups.RootDirName)
	case storage.LocConfig:
		return appconfig.Path()
	case storage.LocAIConfig:
		return aiconfig.Path()
	case storage.LocMCPConfig:
		return mcp.ConfigFilePath()
	case storage.LocEnvVars:
		return envvars.Path()
	}
	return ""
}

// appDataChild 应用数据根下的子项；根目录定位不到时返回空串，
// 不能退化成相对路径（那样会去删当前工作目录下的同名目录）。
func appDataChild(name string) string {
	root := appDataRoot()
	if root == "" {
		return ""
	}
	return filepath.Join(root, name)
}

// applyPendingStorageCleanup 在 wails.Run 创建 WebView2 之前执行上次排下的清理。
// 多窗口时另一个进程可能还占着配置目录，那种情况保留标记，下次启动再试。
func applyPendingStorageCleanup() {
	for _, result := range storageService.ApplyPending() {
		if result.Reason != "" {
			writeAppLog("warn", "启动前清理未完成：%s（剩余 %d 项，%v）", result.Label, result.Remaining, result.Reason)
			continue
		}
		writeAppLog("info", "启动前清理完成：%s，释放 %d 字节", result.Label, result.Freed)
	}
}

// ---- 工作区破坏防护（internal/wipeguard）----
//
// 原 wipeguard_app.go：引擎在 internal/wipeguard，十二条 WipeGuard* 绑定在
// internal/wipeguard/bindings.go（随 Service 嵌入 App）。这里只剩宿主注入与两处
// 跨域钩子（存储清理门闩在 storageService 的 BeforeClear 里）。

// wipeGuardService 包级服务（对齐 memo.SetDeps / storageService 先例）。
// 备份根由引擎内部解析：设置里的 backupRoot 优先（校验见方案 §4.1），
// 默认 <应用数据>/wipe-guard。
var wipeGuardService = wipeguard.New(wipeguard.Deps{Root: appDataRoot, Logf: writeAppLog})

func init() {
	// 补丁两阶段写入的备份点（patch_write.go）已把原字节读进内存，顺手持久化成
	// 可跨会话恢复的备份；patch 引擎不 import main，走包级钩子（对齐 patch.AppDataDir 惯例）。
	patch.OnWriteBackup = func(root, rel, abs string, content []byte) {
		_ = wipeGuardService.Store(root, rel, abs, content)
	}
	// 插件安装 / 更新 / 卸载的整目录增删期间关掉 watcher 的破坏计数：这是应用自己
	// 发起的合法批量替换（删旧目录 → 复制新目录），不该被当成大范围文件消失。
	// 启发式（净消失抵消 + .git 排除）能挡住常见形态，但版本结构大改（文件数骤减）
	// 仍会漏网，所以由发起方显式声明。
	plugins.OnBulkMutate = func() func() {
		watch.BeginQuiet()
		return watch.EndQuiet
	}
}
