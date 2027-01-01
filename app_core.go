package main

import (
	"context"
	"datalens/internal/lightedit"
	"datalens/internal/windowreg"
	"desktopprobe/engine"
	"errors"
	"github.com/wailsapp/wails/v3/pkg/application"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"datalens/internal/activity"
	"datalens/internal/agentcli"
	"datalens/internal/aiartifact"
	"datalens/internal/aibacking"
	"datalens/internal/aicatalog"
	"datalens/internal/aichat"
	"datalens/internal/aiconfig"
	"datalens/internal/aigen"
	"datalens/internal/aigroups"
	"datalens/internal/aiimagepolicy"
	"datalens/internal/aimemory"
	"datalens/internal/aipermissions"
	"datalens/internal/aischedule"
	"datalens/internal/aitimer"
	"datalens/internal/aitransport"
	"datalens/internal/aiusage"
	"datalens/internal/aiworklog"
	"datalens/internal/appconfig"
	"datalens/internal/appdata"
	"datalens/internal/applog"
	"datalens/internal/appservices"
	"datalens/internal/autostart"
	"datalens/internal/bridgembox"
	"datalens/internal/browser"
	"datalens/internal/capability"
	"datalens/internal/clipboard"
	"datalens/internal/cmdbridge"
	"datalens/internal/cognition"
	"datalens/internal/convertcli"
	"datalens/internal/crashrecovery"
	"datalens/internal/dbclient"
	"datalens/internal/debugconsole"
	"datalens/internal/desktopmcp"
	"datalens/internal/dpapi"
	"datalens/internal/envvars"
	"datalens/internal/filehash"
	"datalens/internal/fileio"
	"datalens/internal/fsops"
	"datalens/internal/gitguard"
	"datalens/internal/gitinfo"
	"datalens/internal/hotkeys"
	"datalens/internal/httpclient"
	"datalens/internal/imageinfo"
	"datalens/internal/integration"
	"datalens/internal/launchargs"
	"datalens/internal/mavenproject"
	"datalens/internal/mcp"
	"datalens/internal/mcpsamples"
	"datalens/internal/memo"
	"datalens/internal/netguard"
	"datalens/internal/notify"
	"datalens/internal/oauthquota"
	"datalens/internal/orchestration"
	"datalens/internal/patch"
	"datalens/internal/peerchat"
	"datalens/internal/plugins"
	"datalens/internal/presetcatalog"
	"datalens/internal/previewassets"
	"datalens/internal/reading"
	"datalens/internal/run"
	"datalens/internal/runproject"
	"datalens/internal/sandbox"
	"datalens/internal/screencap"
	"datalens/internal/screenshot"
	"datalens/internal/search"
	"datalens/internal/secondinstance"
	"datalens/internal/sessionindex"
	"datalens/internal/sessionstore"
	"datalens/internal/shellexec"
	"datalens/internal/skills"
	"datalens/internal/sqlview"
	"datalens/internal/storage"
	"datalens/internal/structuredir"
	"datalens/internal/terminal"
	"datalens/internal/toolchain"
	"datalens/internal/toolsettings"
	"datalens/internal/tray"
	"datalens/internal/update"
	"datalens/internal/usagestats"
	"datalens/internal/watch"
	"datalens/internal/webtools"
	"datalens/internal/winutil"
	"datalens/internal/wipeguard"
	"datalens/internal/workspacemark"
	"datalens/internal/workspaceprofile"
	"datalens/internal/wsconn"
)

const appVersion = "v1.5.0"

// 绑定承载类型的别名：App 匿名嵌入后，包内 Service 的导出方法自动进 *App
// 方法集（v3 的绑定面即方法集），前端 FQN 仍是 main.App.<Method>。
//
// 为什么用别名而不是直接嵌 *memo.Service：Go 的匿名嵌入要求同一类型只能出现
// 一次，而 App 已经有 *sessionstore.Service（字段名 Service）；每个域一个未导出
// 别名，字段名互不相同，方法提升与绑定名都不受影响。
type (
	autoStartService     = autostart.Service
	memoService          = memo.Service
	sessionindexService  = sessionindex.Service
	activityService      = activity.Service
	usagestatsService    = usagestats.Service
	previewassetsService = previewassets.Service
	httpclientService    = httpclient.Service
	filehashService      = filehash.Service
	imageinfoService     = imageinfo.Service
	shellexecService     = shellexec.Service
	clipboardService     = clipboard.Service
	screencapService     = screencap.Service
	hotkeysService       = hotkeys.Service

	aiArtifactService    = aiartifact.Service
	aiBackingService     = aibacking.Service
	aiCatalogService     = aicatalog.Service
	presetCatalogService = presetcatalog.Service
	aiGenService         = aigen.Service
	aiImagePolicyService = aiimagepolicy.Service
	aiUsageService       = aiusage.Service
	aiWorklogService     = aiworklog.Service
	aiMemoryService      = aimemory.Service
	aiPermissionsService = aipermissions.Service
	workspaceMarkService = workspacemark.Service
	cognitionBindings    = cognition.Bindings
	pluginsBindings      = plugins.Bindings

	mavenService         = mavenproject.Service
	sandboxService       = sandbox.Service
	runProjectService    = runproject.Service
	sqlviewService       = sqlview.Service
	updateService        = update.Service
	envvarsService       = envvars.Service
	patchService         = patch.Service
	webtoolsService      = webtools.Service
	toolsettingsService  = toolsettings.Service
	structuredirService  = structuredir.Service
	dbclientService      = dbclient.Service
	gitinfoService       = gitinfo.Service
	desktopmcpService    = desktopmcp.Service
	winutilService       = winutil.Service
	orchestrationService = orchestration.Service
	oauthQuotaService    = oauthquota.Service
	storageBindings      = storage.Bindings
	wipeguardBindings    = wipeguard.Bindings
	aiScheduleBindings   = aischedule.Bindings
	gitguardService      = gitguard.Service
	agentService         = agentcli.Service
	aiTimerService       = aitimer.Service
	startupBindings      = windowreg.StartupBindings
)

// ===== App 结构与构造 =====
type App struct {
	settingsDirectory    settingsDirectoryTransaction // guarded by settingsOpenMu
	settingsOwnerPage    settingsOwnerPageTx          // guarded by settingsOpenMu
	settingsOwnerActions settingsOwnerActionTx

	settingsOpenMu         sync.Mutex            // serialize singleton creation and navigation
	*reading.Reader                              // 阅读模式引擎（internal/reading），提升方法即 Wails 绑定
	*run.Runner                                  // 运行代码引擎（internal/run）
	*browser.Host                                // 内嵌浏览器引擎（internal/browser）
	*search.Searcher                             // 工作区检索 / glob（internal/search）
	scheduler              *aischedule.Scheduler // AI 定时任务调度器（internal/aischedule）；非导出：启停方法不提升为 Wails 绑定，绑定面在 *aiScheduleBindings
	*cmdbridge.Bridge                            // 进程桥：插件 / AI 终端命令（internal/cmdbridge）
	*terminal.Terminal                           // 内置终端后端（internal/terminal）
	*toolchain.Toolchain                         // 语言环境检测（internal/toolchain）
	*aiconfig.Store                              // AI 配置文件读写（internal/aiconfig）
	*plugins.Manager                             // 插件与市场（internal/plugins）
	AppServices            *appservices.Registry // 插件后台服务托管（internal/appservices）
	*skills.Skills                               // 内置技能与 agent 技能注册（internal/skills）
	*screenshot.Capturer                         // 应用窗口截图（internal/screenshot）
	*notify.Notifier                             // 系统通知（internal/notify）
	*watch.Watcher                               // 工作区文件监听（internal/watch）
	*fileio.Files                                // 文件读写与编码（internal/fileio）
	*fsops.FS                                    // 目录与条目操作（internal/fsops）
	*debugconsole.Console                        // 调试控制台日志（internal/debugconsole）
	*aichat.Chat                                 // AI 对话与流注册表（internal/aichat）
	sockets                *wsconn.SocketPool    // 仅内部使用，不提升为前端绑定
	*integration.Registrar                       // Windows 文件关联 / 右键菜单 / PATH（internal/integration）
	*mcpsamples.Samples                          // 内置 MCP 示例（internal/mcpsamples）
	*sessionstore.Service                        // AI 会话磁盘存储（internal/sessionstore）
	*peerchat.Hub                                // 平等群聊，首次开启时才创建隔离试用库
	*aigroups.GroupStore                         // AI 群聊磁盘存储（internal/aigroups），提升方法即 AIGroup* 绑定
	*mcp.Client                                  // MCP 客户端与子进程管理（internal/mcp）
	*autoStartService
	*memoService                                   // 快捷便签存储（internal/memo），提升方法即 Memo* 绑定
	*sessionindexService                           // AI 会话搜索索引（internal/sessionindex）
	*activityService                               // 操作留痕（internal/activity）
	*usagestatsService                             // AI 使用统计（internal/usagestats）
	*previewassetsService                          // 预览资源注册表（internal/previewassets）
	*httpclientService                             // 接口调试 HTTP 请求发送（internal/httpclient）
	*filehashService                               // 文件哈希（MD5/SHA-1/SHA-256/SHA-512，internal/filehash）
	*imageinfoService                              // 图片元信息与有限 EXIF（internal/imageinfo）
	shellexecService                               // 资源管理器定位 / 默认应用打开（internal/shellexec），提升方法即 ShowInFolder / OpenWithDefaultApp 绑定
	clipboardService                               // 系统剪贴板图片与文件列表（internal/clipboard），提升方法即 GetClipboardImage / CopyFilesToClipboard / ReadClipboardFiles 绑定
	*screencapService                              // 屏幕截图绑定面（internal/screencap），提升方法即 ScreenCapture* / GetScreenCaptureSettings 绑定
	*hotkeysService                                // 全局快捷键绑定面（internal/hotkeys），提升方法即 GlobalHotkey* 绑定
	*aiArtifactService                             // AI 工具结果大对象落盘区（internal/aiartifact）
	*aiBackingService                              // 会话沙盒工作区（internal/aibacking）
	*aiCatalogService                              // 模型配置表（internal/aicatalog）
	*presetCatalogService                          // 外部工具预设目录（internal/presetcatalog）
	*aiGenService                                  // 生图/视频执行通道（internal/aigen）
	*aiImagePolicyService                          // AI 图片三层限制（internal/aiimagepolicy）
	*aiUsageService                                // 余额/用量查询（internal/aiusage）
	*aiWorklogService                              // AI 工作日志（internal/aiworklog）
	*aiMemoryService                               // AI 记忆文件写通道（internal/aimemory）
	*aiPermissionsService                          // 工作区权限规则写通道（internal/aipermissions）
	*workspaceMarkService                          // 工作区「已打开过」账本（internal/workspacemark）
	*cognitionBindings                             // 工作区认知索引（internal/cognition）
	*pluginsBindings                               // 插件安装对话框与目录入口（internal/plugins）
	*mavenService                                  // Maven 项目结构（internal/mavenproject）
	*sandboxService                                // 子代理沙箱授权痕迹（internal/sandbox）
	*runProjectService                             // 项目感知运行探测（internal/runproject）
	*sqlviewService                                // 只读 SQL 查询（internal/sqlview）
	*updateService                                 // 检查更新（internal/update）
	*envvarsService                                // 环境变量配置（internal/envvars）
	*patchService                                  // 补丁只读审阅解析（internal/patch）
	*webtoolsService                               // 联网工具与外部工具配置（internal/webtools）
	*toolsettingsService                           // 外部工具配置 v2（tools.json）与 v1 迁移（internal/toolsettings）
	toolRunner             *toolsettings.Reader    // 执行侧读取口（不嵌入：不产生 Wails 绑定）
	*structuredirService                           // 目录结构导出（internal/structuredir）
	*dbclientService                               // 数据库连接与浏览（internal/dbclient）
	*gitinfoService                                // Git 浅集成与图谱（internal/gitinfo）
	*desktopmcpService                             // 桌面控制（windows-mcp）安装与诊断（internal/desktopmcp）
	*winutilService                                // 系统光标等纯平台能力（internal/winutil）
	*orchestrationService                          // 多会话编排控制面（internal/orchestration）
	*oauthQuotaService                             // 通用 OAuth 额度查询（internal/oauthquota）
	*storageBindings                               // 存储与清理（internal/storage）
	*wipeguardBindings                             // 工作区破坏防护（internal/wipeguard）
	*aiScheduleBindings                            // AI 定时任务绑定面（internal/aischedule），提升方法即 AISchedule* 绑定
	*gitguardService                               // AI 起进程前的 Git 守卫（internal/gitguard），提升方法即 GitGuardCheck 绑定
	windowReuse            windowreg.ReuseRequests // 会话复用请求与回执，按 App 隔离
	workspaceDataMu        sync.RWMutex            // 工作区数据根切换与迁移期间的读闸
	workspaceDataMigrating bool                    // 迁移复制与 CAS 期间禁止新数据访问
	workspaceDataOnce      sync.Once
	workspaceDataMigrator  *workspaceprofile.DataMigrator                  // 工作区数据迁移票据（进程内，随 App 走）
	light                  lightedit.Windows                               // 窗口登记与单文件交接（internal/lightedit）
	winReg                 *windowreg.Registry[*application.WebviewWindow] // 进程内窗口集合
	*startupBindings                                                       // 窗口启动项查询；调用窗口由根上下文定位
	geom                   *windowGeometryManager                          // 窗口几何采集/落盘（随 App 走）
	gitExecPlanOnce        sync.Once                                       // 快捷 Git 宿主受控执行票据表（惰性初始化）
	gitExecPlans           *gitinfo.RepoPlanGuard                          // 短期计划票据：窗口 / 工作区 / 配置修订 / 仓库与文件集合 / 目标

	// 屏幕截图（internal/screencap）：引擎不嵌入——资产路由与会话编排不产生 Wails 绑定，
	// 绑定面在上方嵌入的 *screencapService。
	screenCap *screencap.Engine
	capture   captureKeeper // 截图宿主运行态：热键注册结果、本轮是否在等遮罩画好、空闲销毁计时
	// 外部工具能力槽的直调器（internal/capability）：截图的文字识别按 tools.json 的 ocr 槽调后端。
	// 不嵌入——它没有绑定面。
	capability *capability.Runner
	// 全局快捷键（internal/hotkeys）：引擎不嵌入——注册编排不产生 Wails 绑定，
	// 绑定面在上方嵌入的 *hotkeysService。
	globalHotkeys *hotkeys.Manager

	notifyDeps    notify.Deps             // 系统通知依赖（启动登记在 startup 用）
	resources     *watch.ResourceWatcher  // 资源目录监听（memo / ai-session 共用）
	settingsMu    sync.Mutex              // 串行配对配置写入和运行态更新；UI 操作在锁外执行
	bridgeBox     *bridgembox.Service     // 跨 harness 消息信箱引擎（internal/bridgembox，绑定面在 bridge_app.go）
	storage       *storage.Service        // 存储与清理引擎（组合根装配，Bindings 只做转发）
	wipeGuard     *wipeguard.Service      // 工作区破坏防护引擎（同上）
	crashRecovery *crashrecovery.Recovery // 崩溃自愈两阶段流程（internal/crashrecovery；待清与工作区去重状态随实例走）
	// memoDeps 是便签的构造期依赖：包级 API（RootPath / LockForClear）要用同一份，
	// 内部能力因此不必挂到 *Service 上（挂上去就等于新增前端可调绑定）。
	memoDeps        memo.Deps
	sessionStore    *sessionstore.Store // 会话存储实例（Service 与 sessionindex 共用）
	sessionIndex    *sessionindex.Index // 派生搜索索引（SQLite 句柄随实例走）
	*agentService                       // `datalens agent` 隐藏宿主（internal/agentcli），提升方法即 GetAgentRequest / FinishAgentRun 绑定
	*aiTimerService                     // AI 计时器（internal/aitimer）
	ctx             context.Context
	convert         *convertcli.Options
	convertRun      convertcli.RunState

	// 关闭行为：点窗口 X 是直接退出（exit）还是隐藏到托盘（tray）。见 window_close.go。
	closeAction     string
	quitRequested   atomic.Bool // 显式「退出」（菜单 / 托盘右键 / ForceClose）时置位，绕开「最小化到托盘」
	teardownDone    atomic.Bool // 应用级服务（托盘/MCP/插件/工作区监听）只收口一次
	servicesStarted atomic.Bool // 应用级服务是否已启动（替代原包级 sync.Once）
	// --quit 优雅退出（外部重建脚本 / 工具）：各窗口结算 AI 回合后 ack，收齐或超时才退出。
	// 状态见 window_close.go 的 beginGracefulQuit。
	gracefulQuit       windowreg.GracefulQuit
	settingsSaveReview windowreg.SettingsSaveGate[*windowState]
	// settingsRoundMu 保护当前活动设置审查票据（供 SettingsSaveVote 校验窗口实例/代次/修订）。
	settingsRoundMu sync.Mutex
	settingsRound   *settingsCloseTicket
	// 退出诊断：ForceQuitAll / 退出流程调用序号（只用于日志区分轮次，不参与行为）。
	exitDiagSeq atomic.Uint64
	// 测试接缝：nil 时走真实 Wails 窗口事件与激活。正常退出逻辑只用这两个出口。
	closeEventSink  func(*application.WebviewWindow, string, ...any)
	closeFocusSink  func(*application.WebviewWindow)
	appEventSink    func(string, ...any)
	closeTestHook   func(stage string)
	closeWaitBudget time.Duration
	// 应用内更新安装交接：single-flight，成功启动后阻止重复启动；延迟默认 1200ms。
	installMu            sync.Mutex
	installHandoffActive bool
	installLaunched      bool
	installQuitDelay     time.Duration
	trayMu               sync.Mutex
	tray                 *tray.Tray
	trayHintShown        bool
}

// FileData 兼容别名（实现已下沉 internal/fileio）。
type FileData = fileio.FileData

func NewApp() *App {
	// 窗口集合与几何管理器：构造期的事件闭包要捕获它，先建好再传下去。
	winReg := windowreg.New[*application.WebviewWindow]()
	// 系统通知：COM 激活回调要调 App 方法，但构造 App 时还没有实例——
	// 用局部闭包先占好位，a 构造完再接上（不是包级钩子）。
	var toastActivation func(string)
	notifyDeps := notify.Deps{
		Logf:   writeAppLog,
		IconID: appIconID,
		OnToastActivation: func(payload string) {
			if toastActivation != nil {
				toastActivation(payload)
			}
		},
	}
	// 内嵌浏览器：事件 / 日志 / 窗口解析全部随 Deps 注入（不再是 init 钩子）。
	// 后四项是隐藏式只读浏览器（BrowserReadHidden）的依赖：地址预检、回环代理、进程身份核验。
	// 走注入而不让 browser 直接 import：不新增引擎之间的跨域边（TestGoArchPolicy 基线不动）。
	browserDeps := browser.Deps{
		Emit:          func(event string, data any) { routeOwnedEvent(winReg, "browser", event, data) },
		Logf:          writeAppLog,
		ParentForCall: parentForCall,
		FindParent:    findWailsWindow,
		ValidateURL: func(ctx context.Context, rawURL string) error {
			_, err := netguard.ValidatePublicURL(ctx, rawURL)
			return err
		},
		NewGuardProxy: func() (browser.GuardProxy, error) {
			// 回环代理串系统代理出网（与 web_fetch 同口径；非公网目标仍在本地被拒）
			return netguard.NewProxy(netguard.ProxyOptions{Upstream: aitransport.SystemProxy()})
		},
		CountProfileProcesses: func(dir string) int { return len(winutil.WebView2ProcessesByProfile(dir)) },
		KillProfileProcesses: func(dir string) (int, error) {
			killed, _, err := winutil.TerminateWebView2GroupByProfile(dir)
			return killed, err
		},
	}
	// 内置 MCP 示例的依赖：字面量里就要用（Samples 与 mcp.Deps.PrepareServer 共用一份）。
	sampleDeps := mcpsamples.Deps{Logf: writeAppLog, Version: appVersion}
	// 搜索器先声明变量：watchDeps 的文件变化回调要指向同一个实例（见下方 Searcher 字段）。
	var searcherSvc *search.Searcher
	watchDeps := watch.Deps{
		Emit: func(event string, data any) { emitAppEvent(event, data) },
		Logf: writeAppLog,
		// 文件监听事件 / 工作区切换关闭 → 搜索分页摘要按根失效（包级函数，不是绑定）。
		OnWorkspaceChanged: func(root string) { search.InvalidateWorkspaceCache(searcherSvc, root) },
	}
	scheduleDeps := aischedule.Deps{
		Emit: func(event string, data any) { emitAppEvent(event, data) },
		Logf: writeAppLog,
	}
	// 工作区数据容器解析（profile 存储就绪后由 a.workspaceDataContainer 实现）：
	// 引擎在构造期拿闭包，运行时才调用，容器按 workspaceId 隔离项目内/外置数据。
	var dataContainer func(string) (string, error)
	dataContainerFn := func(workspace string) (string, error) {
		if dataContainer == nil {
			return "", workspaceprofile.ErrUnavailable
		}
		return dataContainer(workspace)
	}
	// 便签服务：依赖在构造期注入（不再是 SetDeps 包级单例）；storage 的门闩闭包
	// 与绑定方法共用同一份 deps（包级函数式 API 收 Deps，不把内部能力提升成绑定）。
	memoDeps := memo.Deps{AppDataDir: appDataRoot, DataContainer: dataContainerFn, Logf: func(format string, args ...any) { applog.Write("info", format, args...) }, OwnerForCall: callerWindowName, CallerKeyForCall: callerWindowIdentity}
	memoSvc := memo.New(memoDeps)
	// 更新安装的联合退出预检回环：宿主回调在 a 构造完成后接线。
	var installUpdateAfterReview func(func() error) error
	// 调度器实例只建一份：具名 scheduler 字段（启停 / 清理接线）与 aiScheduleBindings
	// （6 个 AISchedule* 绑定）必须指向同一个 Scheduler。
	aiScheduler := aischedule.NewScheduler(scheduleDeps)
	// 外部工具 v2 服务先建：mcp 与 webtools 的「配置从哪来」都注入它的执行侧读取口，
	// 而 App 字面量里两者与它同级，没法互相引用——所以先落到局部变量再传进去。
	// Reader 不是 Service 的方法（不产生 Wails 绑定），执行侧读取口只走它。
	toolSvc := toolsettings.New(toolsettings.Deps{
		DesktopWorker:   desktopmcp.WorkerConfig,
		DesktopDefaults: desktopmcp.DefaultWorkerNames(),
		ManagedPython:   desktopmcp.ManagedDesktopPython,
		Root:            appDataRoot,
		Seal:            dpapi.Protect,
		// dpapi.Unprotect 不带 description（只在加密时写进元数据），这里适配成两参形态。
		Unseal: func(stored, _ string) (string, error) { return dpapi.Unprotect(stored) },
		Logf:   writeAppLog,
	})
	toolRunner := toolsettings.RuntimeReader(toolSvc)
	searcherSvc = &search.Searcher{DataContainer: dataContainerFn}
	a := &App{Reader: reading.NewReader(reading.Deps{
		Emit:         func(event string, data any) { routeOwnedEvent(winReg, "reading", event, data) },
		Logf:         writeAppLog,
		DebugEnabled: applog.DevMode,
	}), Runner: run.NewRunner(run.Deps{Emit: func(event string, data any) { routeOwnedEvent(winReg, "run", event, data) }}), Host: browser.NewHost(browserDeps), Searcher: searcherSvc, scheduler: aiScheduler, aiScheduleBindings: aischedule.NewBindings(aiScheduler), Bridge: cmdbridge.NewBridge(cmdbridge.Deps{Emit: func(event string, data any) { routeOwnedEvent(winReg, "cmd", event, data) }}), Terminal: terminal.NewTerminal(terminal.Deps{Emit: func(event string, data any) { routeOwnedEvent(winReg, "term", event, data) }}), Toolchain: &toolchain.Toolchain{}, Store: &aiconfig.Store{}, Manager: plugins.NewManager(plugins.Deps{
		Logf:   writeAppLog,
		Config: pluginsConfigStore{},
		// 整目录增删期间关掉 watcher 的破坏计数：删旧目录→复制新目录在 watcher
		// 看来是几十上百条删除，不声明会被工作区破坏防护误判。
		OnBulkMutate: func() func() {
			watch.BeginQuiet()
			return watch.EndQuiet
		},
		// 安装 / 更新进度（plugin-install-progress）走全局广播：下载是 app 级事实，
		// 多窗口各画一条自己的进度没有意义，也不该按 sender 过滤。
		Emit: func(event string, data any) { emitAppEvent(event, data) },
	}), AppServices: appservices.New(appservices.Deps{Logf: writeAppLog}), Skills: skills.NewSkills(skills.Deps{Logf: writeAppLog, Version: appVersion}), Capturer: screenshot.NewCapturer(screenshot.Deps{
		ParentForCall: parentForCall,
		FindParent:    findWailsWindow,
	}), Notifier: notify.NewNotifier(notifyDeps), Watcher: watch.NewWatcher(watchDeps), Samples: mcpsamples.NewSamples(sampleDeps), Files: &fileio.Files{}, FS: &fsops.FS{DataContainer: dataContainerFn}, Registrar: &integration.Registrar{}, Console: &debugconsole.Console{}, GroupStore: aigroups.NewGroupStore(aigroups.Deps{OwnerForCall: callerWindowName}), Client: mcp.NewClient(mcp.Deps{
		ConfigDir: appDataRoot,
		Logf:      writeAppLog,
		Version:   appVersion,
		// 运行态的 MCP 来源与编辑落盘都走 tools.json（v3）；旧版本 tools.json 留档改名为 .v2.bak。
		ReadSources:    toolRunner.MCPServers,
		DesktopSchema:  engine.DesktopWorkerSchema,
		DesktopOverlay: engine.StartDesktopOverlay,
		DesktopHotkey:  mcp.StartDesktopHotkey,
		WriteSources:   toolRunner.MCPServersSave,
		// 远程来源的 Bearer 令牌：dpapi: 引用 → tool-keys.json 解密（与内置提供方同一条链）。
		ResolveToken: toolRunner.ResolveToken,
		// 截图直达模型：内置桌面执行器的 Screenshot / Snapshot 结果图带结构化引用，前端附进对话。
		ImageToModel: desktopmcp.ImageToModel,
		PrepareServer: func(cfg mcp.MCPServerConfig) {
			mcpsamples.EnsureServerScript(cfg, sampleDeps)
		},
	}), memoService: memoSvc, activityService: activity.NewService(activity.Deps{Logf: writeAppLog}), usagestatsService: usagestats.New(usagestats.Deps{Logf: writeAppLog}), previewassetsService: &previewassets.Service{}, httpclientService: httpclient.New(httpclient.Deps{AppDataDir: appDataRoot, Logf: writeAppLog}), filehashService: &filehash.Service{}, imageinfoService: &imageinfo.Service{}, shellexecService: shellexec.Service{}, clipboardService: clipboard.Service{}, aiArtifactService: &aiartifact.Service{}, aiBackingService: &aibacking.Service{}, aiCatalogService: aicatalog.New(aicatalog.Deps{AppDataDir: appDataRoot, Version: appVersion}), presetCatalogService: presetcatalog.New(presetcatalog.Deps{AppDataDir: appDataRoot, Version: appVersion}), aiGenService: aigen.New(aigen.Deps{Version: appVersion, DataContainer: dataContainerFn}), aiImagePolicyService: &aiimagepolicy.Service{}, aiUsageService: aiusage.New(aiusage.Deps{Version: appVersion}), aiWorklogService: aiworklog.New(aiworklog.Deps{Logf: writeAppLog, DataContainer: dataContainerFn}), workspaceMarkService: &workspacemark.Service{}, cognitionBindings: cognition.NewBindings(cognition.Deps{
		Logf:          func(format string, args ...any) { applog.Write("info", "cognition: "+format, args...) },
		OwnerForCall:  callerWindowName,
		DataContainer: dataContainerFn,
	}), mavenService: &mavenproject.Service{}, sandboxService: &sandbox.Service{}, runProjectService: &runproject.Service{}, sqlviewService: &sqlview.Service{}, updateService: update.New(update.Deps{Version: appVersion, DataDir: appDataRoot(), Emit: func(event string, data any) { emitAppEvent(event, data) }, Logf: writeAppLog, InstallAfterReview: func(start func() error) error {
		if installUpdateAfterReview == nil {
			return errors.New("应用尚未就绪，未启动安装程序")
		}
		return installUpdateAfterReview(start)
	}}), envvarsService: &envvars.Service{}, webtoolsService: webtools.New(webtools.Deps{DataContainer: dataContainerFn}), toolsettingsService: toolSvc, toolRunner: toolRunner, structuredirService: structuredir.New(structuredir.Deps{
		SaveFileDialog: func(title, defaultName, filter string) (string, error) {
			return (&App{}).ShowSaveFileDialog(nil, title, defaultName, filter)
		},
		WriteText: func(path, text string) error {
			return (&fileio.Files{}).SaveFile(path, text, "lf", false, "utf-8")
		},
		DataContainer: dataContainerFn,
	}), dbclientService: dbclient.New(dbclient.Deps{Logf: writeAppLog}), gitinfoService: gitinfo.New(gitinfo.Deps{OnMutateWorktree: func() func() {
		watch.BeginQuiet()
		return watch.EndQuiet
	}, DataContainer: dataContainerFn}), desktopmcpService: desktopmcp.NewService(), winutilService: &winutil.Service{}, orchestrationService: &orchestration.Service{}, oauthQuotaService: &oauthquota.Service{}, aiTimerService: aitimer.NewService(func(event string, data any) { emitAppEvent(event, data) })}

	a.Hub = peerchat.New(peerchat.Deps{
		Root: appDataRoot, Provider: peerchat.Demo{},
		Notify: func(room string) { emitAppEvent("peerchat:changed", room) },
	})
	// Restricted settings read channels: targets are resolved from the real
	// calling settings window, route generation and workspace data root.
	a.aiMemoryService = aimemory.New(aimemory.Deps{ResolveSettings: a.settingsMemoryTarget})
	a.aiPermissionsService = aipermissions.New(aipermissions.Deps{
		DataContainer:   dataContainerFn,
		ResolveSettings: a.settingsProjectRulesRoot,
	})
	// App 已建好：更新安装必须走联合退出预检与提交前复核后才启动。
	installUpdateAfterReview = a.installUpdateAfterReview

	// 组合根：先建 wipe-guard（供 storage 的门闩与 patch 的写前备份用），
	// 再建 storage（它的 BeforeClear 里挂着指向 wipe-guard 的闭包），最后把
	// 两个绑定承载类型接上——顺序是真实的依赖顺序，写在这里而不是靠 init 字典序。
	a.wipeGuard = wipeguard.New(wipeguard.Deps{Root: appDataRoot, Logf: writeAppLog})
	// Git 守卫（AI 起进程前的硬闸）：Config 每次现读 config.json——启用面是用户在文件里改的，
	// 缓存会让「改完立刻试一条」看起来没生效。投影留在组合根而不是让 gitguard 反向 import
	// appconfig：磁盘 schema 归 appconfig，守卫语义归 gitguard（同 plugins.ConfigStore 的分工）。
	a.gitguardService = gitguard.New(gitguard.Deps{
		Logf: writeAppLog,
		Root: appDataRoot,
		Config: func() gitguard.Config {
			raw := appconfig.Read().GitGuard
			if raw == nil {
				return gitguard.Config{}
			}
			return gitguard.Config{NodeExe: raw.NodeExe, Roots: raw.Roots, TimeoutMs: raw.TimeoutMs}
		},
	})
	// 无头运行宿主的三个退出动作都在这里收口：正常收口是关窗；期限 / 中断先关窗再兜底硬退；
	// 消息循环尚未起来（application.New 之前）时没有可关的窗口，直接按终态码退出。
	a.agentService = agentcli.NewService(agentcli.ServiceDeps{
		Logf:          writeAppLog,
		AppDataRoot:   appDataRoot,
		Version:       appVersion,
		ConfigSources: agentConfigSources(a.workspaceDataContainer),
		AttachConsole: winutil.AttachParentConsole,
		StdoutUsable:  patch.PatchStdoutUsable,
		Quit:          quitApp,
		HardExit: func(after time.Duration, code int) {
			if wailsApp != nil {
				time.AfterFunc(after, func() { os.Exit(code) })
				quitApp()
				return
			}
			os.Exit(code)
		},
	})
	dataContainer = a.workspaceDataContainer
	a.memoDeps = memoDeps
	a.storage = storage.New(storage.Deps{
		Location:              a.storageLocation,
		DataContainer:         a.workspaceDataContainer,
		RemoveToRecycleBin:    fsops.RemoveToRecycleBin,
		ActiveBrowserProfiles: browser.ActiveProfileDirs,
		KeepWorktreeNames:     a.registeredWorktreePaths,
		BeforeClear: map[string]func(string) (func(), error){
			"session-index": func(string) (func(), error) { a.sessionIndex.Reset(); return nil, nil },
			"ai-schedule":   func(string) (func(), error) { a.scheduler.CloseForWipe(); return nil, nil },
			"ai-usage":      func(string) (func(), error) { usagestats.Close(); return nil, nil },
			"ai-sessions":   func(string) (func(), error) { return a.lockSessionsForClear() },
			"memo":          func(string) (func(), error) { return memo.LockForClear(memoDeps, "global", "") },
			"ws-memo":       func(ws string) (func(), error) { return memo.LockForClear(memoDeps, "workspace", ws) },
			"ws-cognition": func(ws string) (func(), error) {
				container, err := a.workspaceDataContainer(ws)
				if err != nil {
					return nil, err
				}
				return cognition.LockForClearIn(ws, container)
			},
			"wipe-guard": func(string) (func(), error) { return a.wipeGuard.PrepareClear() },
		},
	})
	// 崩溃自愈实例：两阶段流程在 internal/crashrecovery，归档/清理/日志经窄依赖注入
	//（不新增引擎之间的跨域边，crashrecovery 不 import storage/applog）；待清与
	// 工作区去重状态随实例走，不再挂根包全局。
	a.crashRecovery = crashrecovery.New(crashrecovery.Deps{
		Logf:              writeAppLog,
		ArchiveCrashLog:   preserveCrashedLog,
		CacheIDs:          a.storage.CacheIDs,
		WorkspaceCacheIDs: a.storage.WorkspaceCacheIDs,
		Clear: func(ids []string, root string) crashrecovery.CleanReport {
			return crashCleanReport(a.storage.Clear(ids, root))
		},
	})
	// 会话存储：应用数据目录不可用时 Store 为 nil，各绑定返回 appdata.ErrNoRoot，
	// 派生索引（sessionindex）也拿同一个实例读会话——两处不再各自推一遍路径。
	a.sessionStore = newSessionStore()
	a.sessionIndex = sessionindex.NewIndex(appDataRoot())
	a.Service = sessionstore.NewService(sessionstore.Deps{
		Store: a.sessionStore,
		Owner: callerWindowName,
		ReviewRoot: func() string {
			if root := appDataRoot(); root != "" {
				return filepath.Join(root, appdata.TurnReviewDir)
			}
			return ""
		}(),
		Hooks: sessionstore.Hooks{
			BodyChanged: a.sessionIndex.MarkDirty,
			MetaChanged: a.sessionIndex.UpdateMeta,
			Removed:     a.sessionIndex.Delete,
			Cleared:     a.sessionIndex.Clear,
		},
	})
	a.sessionindexService = sessionindex.New(sessionindex.Deps{
		Index: a.sessionIndex,
		Sessions: func() (sessionindex.Store, error) {
			if a.sessionStore == nil {
				return nil, appdata.ErrNoRoot
			}
			return a.sessionStore, nil
		},
	})
	// AI 传输链：transport 先建（chat 要用它），chat 再把 AttachWatchdog 交给它。
	// AttachWatchdog 是 aichat 的包级函数，不依赖 chat 实例，所以这里没有循环。
	a.resources = watch.NewResourceWatcher(watch.Deps{
		Emit: func(event string, data any) { emitAppEvent(event, data) },
		Logf: writeAppLog,
	})
	// 跨 harness 消息信箱：目录监听复用上面的 resources（按窗口 owner 各注册一条），
	// 落盘真源在 external-tools.json 的 bridgeMailboxEnabled，由 bridge_app.go 的绑定切开关。
	a.bridgeBox = bridgembox.New(bridgembox.Config{
		Root:       appdata.Root(),
		Watcher:    a.resources,
		Settings:   toolSvc,
		OwnerAlive: func(name string) bool { return winReg.Get(name) != nil },
		Emit:       emitBridgeWake,
		Logf:       writeAppLog,
	})
	a.sockets = wsconn.NewSocketPool(16)
	transport := aitransport.New(aitransport.Deps{
		HasSocket: a.sockets.HasSocket,
		AcquireSocket: func(req *http.Request, rt http.RoundTripper, key string, idle time.Duration, limit int64) (aitransport.WSLease, *http.Response, error) {
			return a.sockets.Acquire(req, rt, key, idle, limit)
		},
		Logf:           writeAppLog,
		Version:        appVersion,
		LogsDir:        applog.Dir,
		AttachWatchdog: aichat.AttachWatchdog,
	})
	a.Chat = aichat.New(aichat.Deps{
		Transport: transport,
		Emit:      func(event string, payload any) { emitAppEvent(event, payload) },
		Logf:      writeAppLog,
	})
	// 补丁引擎：写前备份指向 wipe-guard（两阶段写入已把原字节读进内存，
	// 宿主顺手持久化成可跨会话恢复的备份，方案 §4.2）。
	a.patchService = patch.New(patch.Deps{
		Logf:          writeAppLog,
		DataContainer: a.workspaceDataContainer,
		OnWriteBackup: func(root, rel, abs string, content []byte) {
			_ = a.wipeGuard.Store(root, rel, abs, content)
		},
	})
	a.winReg = winReg
	a.startupBindings = windowreg.NewStartupBindings(winReg, stateForCaller,
		func(reg *windowreg.Registry[*application.WebviewWindow], ctx context.Context) *windowState {
			w := callerWindow(ctx)
			if w == nil {
				return nil
			}
			st := reg.Get(w.Name())
			if st == nil || st.Window() != w {
				return nil
			}
			return st
		})
	a.geom = newWindowGeometryManager(winReg)
	a.notifyDeps = notifyDeps
	toastActivation = a.onToastActivation
	a.pluginsBindings = newPluginsBindings(a.Manager)
	a.storageBindings = storage.NewBindings(a.storage)
	a.wipeguardBindings = wipeguard.NewBindings(a.wipeGuard)
	a.resources.OnEvent = a.sessionIndex.ResourceChanged
	a.wireServiceHooks()
	a.autoStartService = autostart.New(appconfig.AutoStart, appconfig.SaveAutoStart)
	// 外部工具能力槽的直调器：用户亲自点的功能（截图的文字识别）按槽里配置的后端调 MCP 工具，
	// 不经 AI 会话与审批卡。读配置 / 列工具 / 调工具都在本壳接 MCP 客户端。
	a.capability = capability.New(capability.Deps{
		Logf:       func(format string, args ...any) { writeAppLog("info", format, args...) },
		ReadConfig: readToolsConfig,
		Tools:      a.mcpCapableTools,
		Call:       a.mcpCallTool,
	})
	// 屏幕截图引擎（方案见 docs/unfinished-plans/screen-capture.md）：依赖全是函数直传，
	// 窗口动作（投帧、贴屏显示、隐藏保活）经回调回到本壳（window_aux.go）。
	a.screencapService, a.screenCap = screencap.New(screencap.Deps{
		Logf:              writeAppLog,
		Platform:          screencap.NativePlatform(),
		CallerName:        callerWindowName,
		LoadSettings:      captureSettings,
		SaveSettings:      saveCaptureSettings,
		SaveLastSelection: saveCaptureSelection,
		HotkeyRegistered:  a.captureHotkeyRegistered,
		EmitFrame: func(windowName string, info screencap.CaptureFrameInfo) {
			if st := winReg.Get(windowName); st != nil {
				// 事件名写字面量：前端 event-contract-guard 按字面量抽取 Go 侧发射点，与
				// frontend/src/core/event-scope.ts 的登记对账（经常量转发它认不出来）。
				emitWindowEventTo(st.Window(), "capture-frame", info)
			}
		},
		EmitOwner: func(info screencap.CaptureOwnerInfo) {
			// 选区持有权变化（先起手屏锁定）：广播给全部遮罩窗，其余屏据此转被动。
			emitAppEvent("capture-owner", info)
		},
		ClipboardWriteImage: clipboard.SetImage,
		SaveDialog: func(ctx context.Context, defaultName string) (string, error) {
			return a.ShowSaveFileDialog(ctx, "保存截图", defaultName, "*.png")
		},
		SessionEnded:  a.captureSessionEnded,
		OverlaysReady: a.captureOverlaysReady,
		FrameFailed: func(reason string) {
			writeAppLog("warn", "screencap: %s", reason)
			a.notifyCapture("截图失败", reason)
		},
		IsOverlayWindow: a.isCaptureOverlay,
		// 钉在桌面：引擎存图与路由，窗口动作（建窗贴屏、显示、缩放）回到本壳（window_aux.go）。
		PinImage: a.pinCaptureImage,
		PinShown: a.pinShown,
		PinZoom:  a.zoomPin,
		// 文字识别：引擎存结果，临时文件 / 按能力槽调后端（设置里选的那家优先）/ 开结果窗 / 失败通知回到本壳。
		OCR:       a.captureOCR,
		OCRInfo:   a.captureOCRInfo,
		OCRReady:  a.captureOCRReady,
		OCRFailed: a.captureOCRFailed,
		// 发给 AI / 应用内打开：选窗口、投事件、把窗口带到前面回到本壳（图在引擎的内存仓）。
		SendToAI:  a.captureToAI,
		OpenImage: a.captureOpenImage,
	})
	// 全局快捷键引擎：动作回调、系统注册与配置读写全走注入；启动时在 startup 里登记。
	a.hotkeysService, a.globalHotkeys = hotkeys.New(hotkeys.Deps{
		Logf:      writeAppLog,
		Supported: func() bool { return wailsApp != nil && wailsApp.GlobalShortcut != nil },
		Load:      globalHotkeySettings,
		Save:      saveGlobalHotkeySettings,
		Register: func(accel string, fn func()) error {
			if wailsApp == nil || wailsApp.GlobalShortcut == nil {
				return errors.New("全局快捷键管理器不可用")
			}
			return wailsApp.GlobalShortcut.Register(accel, fn)
		},
		Unregister: func(accel string) error {
			if wailsApp == nil || wailsApp.GlobalShortcut == nil {
				return nil
			}
			return wailsApp.GlobalShortcut.Unregister(accel)
		},
		IsRegistered: func(accel string) bool {
			return wailsApp != nil && wailsApp.GlobalShortcut != nil && wailsApp.GlobalShortcut.IsRegistered(accel)
		},
		Handlers: map[string]func(){
			hotkeys.ActionMainWindow: a.toggleMainWindows,
			hotkeys.ActionAIFloat:    func() { a.ensureFloatWindow() },
			hotkeys.ActionTerminal:   a.focusPrimaryTerminal,
			hotkeys.ActionDebug:      func() { a.ensureDebugWindow() },
			hotkeys.ActionCapture:    a.startScreenCapture,
		},
		// 平台门：截图动作在非 Windows 不可用（没有 screencap 平台实现），
		// 热键不注册、设置页该行标「当前平台不支持」、设键被拒（见 window_aux.go 的 actionAvailable）。
		ActionAvailable: actionAvailable,
		OnChange: func(view *hotkeys.HotkeyView) {
			emitAppEvent("global-hotkeys-changed", view)
			go a.refreshCaptureStandby()
		},
	})
	return a
}

// ===== 启动流程 =====

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	// 关闭行为（点 X 退出还是最小化到托盘）：配置在 config.json，前端设置页只负责推过来。
	a.settingsMu.Lock()
	a.closeAction = appconfig.CloseAction()
	a.settingsMu.Unlock()
	if a.convert != nil {
		a.waitConvertTimeout()
		return
	}
	// agent 无头运行与转换模式同理：系统通知、SQL 临时清理、工作区监听、定时任务、
	// 插件后台服务、MCP 客户端等 GUI 附加流程一律不起，只留期限计时（见 internal/agentcli）。
	if agentcli.Active(a.agentService) {
		return
	}
	// 系统通知的应用标识必须在发出第一条 Toast 之前登记好，
	// 否则 Windows 只返回成功、不显示（见 internal/notify 的 ensureToastAppID）。
	// 点击通知的激活回调随 notify.Deps 在 NewApp 装配（见 app_core.go）。
	notify.Prepare(ctx, a.notifyDeps)
	sqlview.CleanupTempFiles()
	reading.CleanupCacheOnStartup()
	// 会话/群聊 .locks/ 启动回收：死租约对（PID 已死且超 1 小时）与过期删除墓碑
	// （会话已不存在、PID 已死且超 24 小时）此前只增不减。尽力而为，失败不挡启动；
	// 多窗口各跑一次无害（删除幂等）。放在业务服务拉起之前：此时还没有活租约写入。
	if a.sessionStore != nil {
		if r := a.sessionStore.ReapStaleLocks(); r.LeasePairs > 0 || r.Tombstones > 0 {
			writeAppLog("info", "会话锁回收：删死租约 %d 对、过期墓碑 %d 个（保留存活 %d、新鲜 %d）",
				r.LeasePairs, r.Tombstones, r.KeptAlive, r.KeptFresh)
		}
	}
	if gs, err := aigroups.Default(); err == nil {
		if r := gs.ReapStaleLocks(); r.LeasePairs > 0 || r.Tombstones > 0 {
			writeAppLog("info", "群聊锁回收：删死租约 %d 对、过期墓碑 %d 个（保留存活 %d、新鲜 %d）",
				r.LeasePairs, r.Tombstones, r.KeptAlive, r.KeptFresh)
		}
	}
	// 运行代码的临时副本 / 编译产物：启动时清一次过期的（7 天），失败不影响启动；
	// 多窗口可能各跑一次，RemoveAll 幂等所以无害。
	go func() { _, _ = a.CleanupRunTempStale() }()
	// 文字识别的临时截图：上次异常退出残留的清一次（截图里可能有隐私）。
	go cleanupOCRTempStale()
	// 全局热键与显示器布局看护：与窗口模式无关，进程活着就工作。
	a.registerGlobalHotkeys()
	a.startScreenWatch()
	// 无主窗口的形态（--ai-float / --debug-console / 终端独立窗口作首窗）：
	// AI 定时任务、插件后台服务、MCP 客户端、使用统计都是主窗口域的服务，
	// 不在这里拉起（ctx 之外拿不到窗口形态，直接按主窗口数判定）。
	// AI 侧服务只在有主窗口的进程里拉起；浮窗/调试台/终端窗首启时先跳过，
	// 之后开出的第一个主窗口经 startAppServices 惰性补齐（审查 P2-1：v3 单进程
	// 多窗口后窗口形态可动态变化，一次性门控会漏掉后续主窗口）。
	if a.winReg.CountMain() > 0 {
		a.startAppServices()
	}
	// 外部文件拖放由前端 runtime.OnFileDrop 注册窗口监听并直接打开；
	// 这里不再订阅 wails:file-drop，否则同一次拖放会被两侧各处理一遍。
}

// ===== AI 服务与二实例 =====

func (a *App) secondInstance(args []string, workingDir string) {
	plan, err := secondinstance.DecideWithLaunch(args, workingDir, appconfig.SingleFileLaunchMode(), secondinstance.Deps{
		ResolveSessionWorkspace: a.ResolveSessionWorkspace,
		RouteWindowForPath:      a.winReg.RouteWindowForPath,
		Warnf: func(format string, args ...any) {
			writeAppLog("warn", format, args...)
		},
	})
	if err != nil {
		writeAppLog("warn", "二实例启动参数无效：%v", err)
		return
	}
	if plan.Kind == "lightEdit" {
		a.quitRequested.Store(false)
		target := plan.Targets[0]
		if err := a.externalLightEditor(target); err != nil {
			writeAppLog("warn", "轻量打开失败：%v", err)
		}
		return
	}
	if a.winReg.Primary() == nil && a.light.HasUnowned() {
		switch plan.Kind {
		case "settings", "memo", "show":
			a.openMainWindow(windowSpec{Targets: plan.Targets, SettingsPane: plan.Pane, MemoLocator: plan.Locator})
			return
		case "deliver":
			if len(plan.Groups) == 0 {
				a.openMainWindow(windowSpec{})
				return
			}
		}
	}
	switch plan.Kind {
	case "quit":
		// --quit：外部（重建脚本等）请求优雅退出。先走设置与便签预检，再让各窗口
		// 结算 AI 回合并落盘，收齐 ack（或超时）再收尾。见 window_close.go。
		a.beginSettingsReviewedQuit()
		return
	case "capture":
		// --screenshot 转发到运行实例：与菜单 / 托盘同一条链路。截图不依附任何窗口——
		// 保持当前窗口的显隐与退出状态。
		if err := a.ScreenCaptureStart(); err != nil {
			writeAppLog("info", "转发截图没能开始：%v", err)
		}
		return
	case "float":
		a.ensureFloatWindow(plan.Targets...)
		return
	case "debug":
		a.ensureDebugWindow()
		return
	}
	// 下面这些分支都会把某个窗口拉到前台，复位退出标记。
	a.quitRequested.Store(false)
	switch plan.Kind {
	case "settings":
		if st := a.winReg.Primary(); st != nil && len(plan.Targets) > 0 {
			deliverOpenTargets(st, openTargetsAny(plan.Targets))
		}
		if err := a.OpenSettingsWindow(nil, plan.Pane, ""); err != nil {
			writeAppLog("warn", "打开设置失败：%v", err)
		}
	case "memo":
		st := a.winReg.Primary()
		if st == nil {
			st = a.winReg.Get("float")
		}
		if st != nil {
			emitWindowEventTo(st.Window(), "app-open-memo", plan.Locator)
			if st.Startup().Mode == windowModeMain && len(plan.Targets) > 0 {
				deliverOpenTargets(st, openTargetsAny(plan.Targets))
			}
			activateWindow(st.Window())
		}
	case "sessionOpen":
		a.openMainWindow(windowSpec{Workspace: plan.Workspace, SessionID: plan.SessionID})
	case "newWindow":
		a.openMainWindow(windowSpec{Targets: plan.Targets, SessionID: plan.SessionID})
	case "harnessWindow":
		// harness 形态的新窗口：Harness=true 会一路传到 windowreg.Spec，
		// 前端 GetWindowHarness() 据此置 window.__harnessWindow（不恢复工作区、根跟会话）。
		a.openMainWindow(windowSpec{Harness: true, Targets: plan.Targets, SessionID: plan.SessionID})
	case "deliver":
		if len(plan.Groups) == 0 {
			a.secondInstanceShow()
			return
		}
		var sessionTarget *windowState
		for _, g := range plan.Groups {
			st := a.deliverGroup(g)
			// 缺陷 C：第一个工作区与会话归属一致的接收窗口补投会话
			//（前端 handleReuseSessionRequest 要求 workspace 匹配）。
			if st != nil && plan.SessionID != "" && sessionTarget == nil &&
				pathKeyForCompare(st.Workspace()) == pathKeyForCompare(plan.Workspace) {
				sessionTarget = st
			}
		}
		if sessionTarget != nil {
			emitWindowEventTo(sessionTarget.Window(), "app-open-ai-session", map[string]string{
				"workspace": plan.Workspace,
				"sessionId": plan.SessionID,
			})
		} else if plan.SessionID != "" {
			// 会话归属解析成功但没有任何接收窗口的工作区匹配：丢弃会话（保持打开
			// 文件），warn 对齐 forwardPlan 注释与提交信息的行为描述。
			writeAppLog("warn", "--ai-session 转发：无工作区匹配的接收窗口（会话 %q 归属 %q），仅投递文件", plan.SessionID, plan.Workspace)
		}
	default:
		a.secondInstanceShow()
	}
}

// deliverGroup 把一组打开目标投给路由指定的窗口。无名组无主窗口存活时开新主窗口
// （旧语义）；路由窗口在转发间隙被关时回落主窗口。返回实际接收的窗口状态
// （可能 nil），供会话补投比对工作区。
func (a *App) deliverGroup(g secondinstance.Group) *windowState {
	var st *windowState
	if g.WindowName == "" {
		st = a.winReg.Primary()
		if st == nil {
			a.openMainWindow(windowSpec{Targets: g.Targets})
			return nil
		}
	} else {
		st = a.winReg.Get(g.WindowName)
		if st == nil {
			st = a.winReg.Primary()
		}
	}
	if st == nil {
		return nil
	}
	deliverOpenTargets(st, openTargetsAny(g.Targets))
	return st
}

// openTargetsAny 把 []launchargs.OpenTarget 转成事件投递的 []any（JSON 形状不变）。
func openTargetsAny(targets []launchargs.OpenTarget) []any {
	out := make([]any, 0, len(targets))
	for _, t := range targets {
		out = append(out, t)
	}
	return out
}

// onToastActivation 系统通知被点击（internal/notify 的 COM 激活回调，可能在任意 COM 线程触发）：
// 先把主窗口拉回前台，再把激活参数原文发给前端自行解析跳转（空参数只拉窗口）。
func (a *App) onToastActivation(payload string) {
	if a.ctx == nil {
		return
	}
	st := a.winReg.Primary()
	if st == nil {
		// 无主窗口形态（浮窗单独运行）：通知点击回退唤起浮窗（审查 P2-9）。
		st = a.winReg.Get("float")
	}
	if st != nil {
		activateWindow(st.Window())
		if strings.TrimSpace(payload) != "" {
			emitWindowEventTo(st.Window(), "ai-notify-activate", payload)
		}
	}
}

// hasArg 判断启动参数里是否带有某个开关（独立窗口/调试控制台等）。
func hasArg(flag string) bool {
	return launchargs.HasFlag(os.Args[1:], flag)
}
