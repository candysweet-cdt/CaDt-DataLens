package main

// host.go：Wails v3 运行时兼容层 + 各引擎的宿主注入（init 阶段一次性接线）。
//
// 由两个文件合并而来（保守档收口）：
//   - host_wails.go：根壳其它文件只依赖这里的应用/主窗口/事件/剪贴板/退出动作。
//     P2 起多窗口共享一个 App 服务实例，窗口级状态经 window_host.go 的 windowState 归属。
//   - host_wiring.go：各引擎包的 deps 注入（原本是每域一个 `*_app.go`）。
//
// 又并入 event_owner.go（事件归属绑定 + 定向投递）：它本身就是「事件出口」的
// 另一半，与 emitAppEvent / emitWindowEventTo 同一职责，拆两份文件反而要跨文件读。
//
// **init 顺序纪律**：Go 的 init 先按文件名字典序、同一文件内按声明顺序。
// 本文件（h）晚于 `embed_assets.go`（e，desktop MCP 注入点）——那边注入的
// mcp.PrepareServer 闭包读取 mcp.Logf，刻意写成转发闭包而不是取函数值，
// 就是为了避免捕获本文件赋值之前的 nil（审查 M3）。新增接线时同样
// 不要在同包 init 之间取函数值快照，一律转发。

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/activity"
	"datalens/internal/agentcli"
	"datalens/internal/aicatalog"
	"datalens/internal/aiconfig"
	"datalens/internal/aigroups"
	"datalens/internal/aipermissions"
	"datalens/internal/aischedule"
	"datalens/internal/appconfig"
	"datalens/internal/appdata"
	"datalens/internal/applog"
	"datalens/internal/browser"
	"datalens/internal/debugconsole"
	"datalens/internal/envvars"
	"datalens/internal/eventowner"
	"datalens/internal/gitguard"
	"datalens/internal/gitinfo"
	"datalens/internal/mcp"
	"datalens/internal/mcpsamples"
	"datalens/internal/orchestration"
	"datalens/internal/plugins"
	"datalens/internal/run"
	"datalens/internal/sessionstore"
	"datalens/internal/skills"
	"datalens/internal/storage"
	"datalens/internal/toolconfig"
	"datalens/internal/usagestats"
	"datalens/internal/windowreg"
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

// ---- 事件归属绑定与定向投递（原 event_owner.go）----
//
// internal/eventowner 负责查归属、选择定向投递或广播，并清理结束的登记；
// 这里只留 Wails 侧接线：绑定从调用上下文取窗口名，投递面读窗口注册表。

// RegisterEventOwner 登记资源 id 属于调用方窗口。
func (a *App) RegisterEventOwner(ctx context.Context, kind, id string) error {
	owner := callerWindowName(ctx)
	if kind == "term" && owner != "" {
		caller := callerWindow(ctx)
		if a.winReg == nil || !a.winReg.WithTerminalReceiver(owner, id, func(w *application.WebviewWindow) bool { return w != nil && w == caller }, func() { eventowner.Register(owner, kind, id) }) {
			return errors.New("终端已经交接到其他窗口，请重新观察")
		}
		return nil
	}
	eventowner.Register(owner, kind, id)
	return nil
}

// UnregisterEventOwner 摘除登记（阅读搜索等一次性请求结束时调用）。
func (a *App) UnregisterEventOwner(ctx context.Context, kind, id string) error {
	eventowner.Unregister(kind, id)
	return nil
}

// routeOwnedEvent 提供窗口级发射和应用级广播。
func routeOwnedEvent(reg *windowreg.Registry[*application.WebviewWindow], kind, event string, data any) {
	eventowner.DispatchOwnedEvent(kind, event, data, func(name, event string, data any) bool {
		st := reg.Get(name)
		if st == nil {
			return false
		}
		w := st.Window()
		if w == nil {
			return false
		}
		// Wails 的返回值表示事件被钩子取消；回退只取决于窗口是否可用。
		w.EmitEvent(event, data)
		return true
	}, emitAppEvent)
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

// ---- 各引擎宿主注入（原 host_wiring.go）的接线地图 ----
// 起所有引擎依赖都走 New(Deps) 在 NewApp 里构造期注入，包级 init 注入已全部退场；
// 下面这份清单保留为「某个域该在哪注入、以及为什么」的读法，不再是可执行代码。
//
// ---- AI 传输与对话（internal/aitransport + internal/aichat）----
// 装配在 NewApp：Transport 与 Chat 随 Deps 注入（日志 / 版本 / 日志目录 / 看门狗）。

// ---- AI 定时任务（internal/aischedule）----
// 事件推送在 startup 拿到 ctx 后接线（见 app_core.go）。

// ---- AI 群聊存储（internal/aigroups）----
// 根目录 <appdata>/ai-groups/，方案 docs/finished-plans/ai-group-chat.md §6.5。
// 群聊不进会话搜索索引（§16.8）、无派生索引钩子——共享对话 JSONL 是唯一真源；
// 绑定方法由 App 匿名嵌入 *aigroups.GroupStore 提升（app_core.go）。

// ---- 系统通知（internal/notify）----
// 注入 OnToastActivation（startup）与 Logf：创建通知前的任何日志都走这里，
// 通知注册/激活失败的诊断不会静默丢弃。

// ---- 阅读模式（internal/reading）----
// 装配在 NewApp：事件出口 / 日志 / 调试开关随 Deps 注入。

// ---- 工作区认知索引（internal/cognition）----
// 写租约的归属窗口名：同进程多窗口下 refcount 会互相放行，按窗口分桶才拦得住
// 两个窗口同时写同一条卷（sessionstore / memo 同款，见 internal/cognition/lease.go）。

// ---- AI 会话磁盘存储（internal/sessionstore）----
// 装配在 NewApp：存储实例、归属窗口与派生索引标脏钩子都随 Deps 走。

// ---- MCP 客户端（internal/mcp）----
// 装配在 NewApp：配置目录 / 日志 / 版本 / 自愈钩子都随 mcp.Deps 注入。
// 图片落地不注入——internal/mcp 自带 DefaultImageSaver（%TEMP%/CaDt-DataLens/mcp-images）。

// ---- 快捷便签 / 会话搜索索引 / 操作留痕 / 使用统计 ----
// 这四个域的绑定方法已随 Service 嵌入 App（见 app_core.go 的别名），
// 依赖在 NewApp 里经 New(Deps) 构造期注入；这里不再有 SetDeps 包级注入。

// ---- 接口调试（HTTP 请求发送）----
// 绑定方法随 Service 嵌入 App（app_core.go 别名）；这里只注入大响应落盘
// 根目录与诊断日志。注意：调试页要能打 localhost / 内网，刻意不带
// internal/webtools 的 SSRF 防护（语义相反，见 internal/httpclient 包注释）。

// ---- AI 侧的配置与日志注入（绑定方法已随 Service 嵌入 App）----

// ---- 补丁库（internal/patch）----
// 绑定方法随 Service 嵌入 App（见 app_core.go 别名），这里只注入补丁库的
// appdata 兜底目录与诊断日志（引擎不 import main）。

// ---- 插件（internal/plugins）----
// 绑定方法随 Bindings 嵌入 App（见 app_core.go 别名）；配置读写走 ConfigStore
// 窄接口（pluginsConfigStore），引擎不 import 本包的 appconfig。

// ---- 开发者工具的宿主注入 ----
// 目录结构导出的保存对话框与写盘是宿主动作（引擎不碰 Wails 与 App）：
// 对话框走 wailsApp（App 零值也能用，只要 wailsApp 已创建）；写盘走 fileio。
// 起改为构造期注入（structuredir.New），装配在 NewApp——这里不再有包级 SetDeps。

// mcpCloseAll 应用退出前全量关闭（总预算 8s）。beforeClose 与 ForceClose 都走这里。
func (a *App) mcpCloseAll() {
	mcp.CloseClient(a.Client)
}

// agentConfigSources 复用各域的配置路径和读入口，只把诊断所需的字段交给 CLI。
func agentConfigSources(dataContainer func(string) (string, error)) agentcli.ConfigSources {
	return agentcli.ConfigSources{
		// 工作区数据容器：项目内模式是项目根本身，外置模式是 <应用数据>/workspaces/<id>。
		// CLI 的工作区技能与记忆索引据此投影到正确的数据根。
		DataContainer: dataContainer,
		AppPath:       appconfig.Path,
		AppDefaults:   func() any { return appconfig.Default() },
		ReadGitGuard: func() *agentcli.ConfigGitGuard {
			cfg := appconfig.Read().GitGuard
			if cfg == nil {
				return nil
			}
			return &agentcli.ConfigGitGuard{Roots: cfg.Roots, NodeExe: cfg.NodeExe}
		},
		GitGuardPath:       gitguard.ReleasePath,
		GitGuardScript:     gitguard.EmbeddedScript,
		AIPath:             aiconfig.Path,
		ReadAI:             aiconfig.Read,
		ModelCatalogPath:   aicatalog.PathAt,
		ModelCatalogV2Path: aicatalog.PathV2At,
		MCPServerNames: func(root string) ([]string, error) {
			// v3 真源是 tools.json 的 sources（v1/v2 旧文件只在应用启动时留档，不再读取）。
			cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
			if errors.Is(err, toolconfig.ErrVersion) {
				return []string{}, nil
			}
			if err != nil {
				return nil, err
			}
			return slices.Sorted(maps.Keys(cfg.Sources)), nil
		},
		MCPSampleNames:   mcpsamples.ServerNames,
		ProjectRulesPath: aipermissions.Path,
		EnvironmentPath:  envvars.Path,
		ReadEnvironment: func() (*agentcli.ConfigEnvironment, error) {
			snap, err := envvars.Get()
			if err != nil || snap == nil {
				return nil, err
			}
			meta := &agentcli.ConfigEnvironment{Encrypted: snap.Encrypted}
			for _, item := range snap.Vars {
				if item.Enabled {
					meta.EnabledNames = append(meta.EnabledNames, item.Name)
				}
			}
			return meta, nil
		},
		RepoRoot:       gitinfo.GitRepoRoot,
		EmbeddedSkills: skills.Embedded,
	}
}

// newPluginsBindings 组装插件绑定承载类型：两个安装对话框与本机定位都是宿主动作
// （引擎不碰 Wails），对话框属主经 ctx 取调用窗口（浮窗置顶时不被压住）。
func newPluginsBindings(manager *plugins.Manager) *plugins.Bindings {
	return plugins.NewBindings(manager, plugins.BindingsDeps{
		OpenFolderDialog: promptPluginFolderDialog,
		OpenZipDialog:    promptPluginZipDialog,
		ShowInFolder:     func(path string) error { return (&App{}).ShowInFolder(path) },
	})
}

// ---- 存储与清理（internal/storage）----
//
// 原 storage_app.go：引擎在 internal/storage（条目表、体积统计、清除与待清理标记），
// 四个 Storage* 绑定在 internal/storage/bindings.go（随 Service 嵌入 App）。
// 宿主侧接线（位置表与删除动作）在 NewApp 的装配段；这里只剩「WebView2 起来之前
// 执行上次排下待清理项」的入口（main.go 调 app.applyPendingStorageCleanup）。

// registeredWorktreePaths 只接受完整登记。nil 表示本轮不可判断，不是零登记。
func (a *App) registeredWorktreePaths() []string {
	return sessionstore.RegisteredWorktreePaths(a.sessionStore)
}

// storageLocation 报告应用真正写数据的位置。已有构造函数的全部复用，
// 免得目录名在写入端与清理端各写一遍、改一处就清错地方。
func (a *App) storageLocation(name string) string {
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
		return a.sessionIndex.Path()
	case storage.LocScheduleDB:
		return aischedule.Path()
	case storage.LocUsageStats:
		return usagestats.Path()
	case storage.LocModelCatalog:
		return aicatalog.PathAt(appDataRoot())
	case storage.LocModelCatalogV2:
		return aicatalog.PathV2At(appDataRoot())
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
		return mcp.ConfigFilePathAt(appDataRoot())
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
func (a *App) applyPendingStorageCleanup() {
	for _, result := range a.storage.ApplyPending() {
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
// 跨域钩子（存储清理门闩在 storage 的 BeforeClear 里）。

// ---- 组合根：需要 App 实例才能接的钩子 ----
//
// 为什么这些不在 init() 里：init 运行时不存在的 App，闭包只能抓包级变量，
// 于是 storage / wipe-guard 被迫做成包级单例，跨域钩子也只能指向全局。
// 在 NewApp 里显式装配（composition root），闭包直接抓 a.<服务>。

// wireServiceHooks 接需要 App 实例的跨域钩子：编排引擎的宿主能力、补丁写前备份。
func (a *App) wireServiceHooks() {
	// ---- 多会话编排（internal/orchestration）----
	// 状态真源落 <appdata>/orchestrations；事件经应用广播、前端按 payload.root 过滤。
	// supervisor 的 session_gone 只查会话目录是否存在，不向 UI 询问“还在跑吗”。
	notifier := a.Notifier
	// 引擎随 App 实例持有（不再有包级 Default）；启停经 orchestration.StartService/
	// StopService 的包级函数，避免 Service 的导出方法变成额外 Wails 绑定。
	a.orchestrationService = orchestration.NewService(appDataRoot(), orchestration.Deps{
		Emit: func(event string, payload any) { emitAppEvent(event, payload) },
		Notify: func(title, body, payload string) {
			_ = notifier.NotifySystemToast(title, body, payload, false)
		},
		SessionExists: func(id string) bool {
			return a.sessionStore != nil && a.sessionStore.SessionExists(id)
		},
		WorkspaceAvailable: func(workspace string) bool {
			key := pathKeyForCompare(workspace)
			if key == "" {
				return false
			}
			for _, st := range a.winReg.List() {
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
			res, err := a.wipeGuard.Snapshot(workspace)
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
			st := stateForCaller(a.winReg, ctx)
			if st == nil {
				return ""
			}
			return st.Workspace()
		},
		WindowForCall: callerWindowName,
		MainWindowForCall: func(ctx context.Context) bool {
			st := stateForCaller(a.winReg, ctx)
			return st != nil && st.Startup().Mode == windowModeMain
		},
	})
}

// pluginsConfigStore 把 config.json 适配成 plugins.ConfigStore：只投影插件关心的三项，
// 在与其他 config.json 写入者共用的 Update 中取投影并修改，禁用列表不能先在锁外合成。
type pluginsConfigStore struct{}

func (pluginsConfigStore) Load() plugins.Config {
	return pluginConfigFrom(appconfig.Read())
}
func pluginConfigFrom(cfg appconfig.Config) plugins.Config {
	return plugins.Config{
		PluginsPathMode: cfg.PluginsPathMode,
		DisabledPlugins: cfg.DisabledPlugins,
		DataSource:      cfg.DataSource,
	}
}

func (pluginsConfigStore) Update(change func(*plugins.Config)) error {
	return appconfig.Update(func(cfg *appconfig.Config) {
		p := pluginConfigFrom(*cfg)
		change(&p)
		cfg.PluginsPathMode = p.PluginsPathMode
		cfg.DisabledPlugins = p.DisabledPlugins
		cfg.DataSource = appconfig.NormalizeMarketSource(p.DataSource)
	})
}

// newSessionStore 按应用数据目录构造会话存储实例；目录不可用时返回 nil，
// 由 Service 统一返回 appdata.ErrNoRoot（与迁移前的 Default() 同语义）。
func newSessionStore() *sessionstore.Store {
	root := appDataRoot()
	if root == "" {
		return nil
	}
	return sessionstore.NewBucketed(filepath.Join(root, sessionstore.SessionsDirName))
}

// lockSessionsForClear 存储清理的会话根门闩；没有可用存储时按「无事可清」放过，
// 但绝不静默当成成功——返回 nil release 表示本轮跳过该项。
func (a *App) lockSessionsForClear() (func(), error) {
	if a.sessionStore == nil {
		return nil, appdata.ErrNoRoot
	}
	return a.sessionStore.LockRootForClear()
}
