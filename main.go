package main

import (
	"datalens/internal/appconfig"
	"desktopprobe/engine"
	"embed"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/agentcli"
	"datalens/internal/applog"
	"datalens/internal/autostart"
	"datalens/internal/convertcli"
	"datalens/internal/crashrecovery"
	"datalens/internal/installercli"
	"datalens/internal/launchargs"
	"datalens/internal/mcpbridge"
	"datalens/internal/search"
	"datalens/internal/mcpserver"
	"datalens/internal/patch"
	"datalens/internal/patchcli"
	"datalens/internal/previewassets"
	"datalens/internal/runtimeguard"
	"datalens/internal/sessionstore"
	"datalens/internal/windowreg"
	"datalens/internal/winutil"
	"datalens/internal/wipeguard"
)

//go:embed all:frontend/dist
var assets embed.FS

// disableMiniMenu 禁用 Edge/WebView2 的「文本选中迷你菜单」（mini menu：Select All /
// Paste / Find … 的白色横条，可编辑区域触发，不受应用主题控制也绕过 JS 的
// contextmenu 接管）。
//
// 主窗口走 v3 原生 Windows.DisabledFeatures（见 main 里的 application.Options）；
// 这里仍保留 go-webview2 fork 的注入点，因为内嵌浏览器标签页（internal/browser）
// 直接依赖 fork 的 pkg/edge，需要同一个 feature 列表。
//
// 注意：不能靠 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 环境变量——go-webview2 会在
// init() 与每次创建环境时调 preventEnvAndRegistryOverrides() 把它清空，参数根本到不了
// 浏览器进程。改走本地补丁的 COM/环境双通道注入点，见
// third_party/go-webview2/webviewloader/app_browser_args.go。
// 须在 WebView2 环境创建之前调用。
//
// msWebOOUI / msPdfOOUI 是微软在 WebView2Feedback#2140 给出的官方 workaround；
// 后两项是旧实现里的名字，保留以兼容不同 Edge 版本（未知 feature 会被忽略）。
const miniMenuDisabledFeatures = "msWebOOUI,msPdfOOUI,msEdgeMiniMenu,msEdgeTextSelectionMenu"

func disableMiniMenu() {
	winutil.SetWebViewExtraBrowserArguments("--disable-features=" + miniMenuDisabledFeatures)
}

// cdpDebugArgs 临时调试辅助：CADT_CDP_PORT 非空时给主窗口 WebView2 开远程调试口
// （仅供自动化排查用，正式构建不受影响）
func cdpDebugArgs() []string {
	if p := strings.TrimSpace(os.Getenv("CADT_CDP_PORT")); p != "" {
		return []string{"--remote-debugging-port=" + p}
	}
	return nil
}

// cliUsageText 顶层 --help 输出（不含末尾换行）：GUI 段 + headless 子命令段拼接。
// main() 打印与 cli_help_guard_test.go 对账共用这一份，防两处漂移。
func cliUsageText() string {
	return launchargs.TopLevelUsage + "\n\n" + convertcli.Usage + "\n\n" + patchcli.Usage + "\n\n" + agentcli.Usage + "\n\n" + mcpbridge.Usage
}

// cliHelp handles explicit information queries only. A command owns its payload.
func cliHelp(args []string) string {
	isHelp := func(v string) bool { return v == "--help" || v == "-h" }
	if len(args) == 1 && isHelp(args[0]) {
		return cliUsageText()
	}
	if len(args) == 2 && isHelp(args[1]) {
		switch args[0] {
		case "agent":
			return agentcli.Usage
		case "mcp-bridge":
			return mcpbridge.Usage
		case "--convert":
			return convertcli.Usage
		case "--check-patch", "--apply-patch", "--revert-patch":
			return patchcli.Usage
		}
	}
	return ""
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--desktop-worker" {
		if len(os.Args) != 2 {
			os.Exit(2)
		}
		if err := engine.RunDesktopWorker(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	disableMiniMenu()
	if help := cliHelp(os.Args[1:]); help != "" {
		winutil.AttachParentConsole()
		fmt.Fprintln(os.Stdout, help)
		os.Exit(0)
	}
	if len(os.Args) == 2 && (os.Args[1] == "--version" || os.Args[1] == "-v") {
		winutil.AttachParentConsole()
		fmt.Fprintf(os.Stdout, "CaDt-DataLens %s\n", appVersion)
		os.Exit(0)
	}
	isAgent := agentcli.IsAgentMode(os.Args[1:])
	isBridgeCommand := len(os.Args) > 1 && os.Args[1] == "mcp-bridge"
	// 独立子命令拥有自己的参数；不得把它们的值当作顶层模式或系统集成开关。
	var topArgs []string
	if !isAgent && !isBridgeCommand {
		topArgs = os.Args[1:]
	}
	if installercli.Run(topArgs) {
		return
	}
	convertOpts, isConvert, convertErr := convertcli.ParseArgs(topArgs)
	if isConvert {
		winutil.AttachParentConsole()
		if convertErr != nil {
			fmt.Fprintln(os.Stderr, convertErr)
			os.Exit(2)
		}
	}

	// 补丁命令行：不启动窗口、不依赖 AI，处理完直接退出。
	if patchOpts, isPatch, patchErr := patchcli.ParseArgs(topArgs); isPatch {
		winutil.AttachParentConsole()
		if patchErr != nil {
			os.Exit(patchcli.ReportParseError(os.Args[1:], patchErr))
		}
		// CLI 不建 App，但补丁写入仍要留可恢复备份：显式构造同一套依赖。
		patchOpts.Deps = patch.Deps{
			Logf: writeAppLog,
			OnWriteBackup: func(root, rel, abs string, content []byte) {
				_ = wipeguard.New(wipeguard.Deps{Root: appDataRoot, Logf: writeAppLog}).
					Store(root, rel, abs, content)
			},
		}
		os.Exit(patchcli.Run(patchOpts))
	}

	// HTTP 工具桥：同 exe 的 headless 子命令（stdio MCP），不建窗口、不读应用数据目录。
	if bridgeCfg, isBridge, bridgeErr := mcpbridge.ParseArgs(os.Args[1:]); isBridge {
		if bridgeErr != nil {
			winutil.AttachParentConsole()
			fmt.Fprintln(os.Stderr, bridgeErr)
			os.Exit(2)
		}
		if bridgeCfg == "" { // ParseArgs recognized a help request, not a config filename.
			winutil.AttachParentConsole()
			fmt.Fprintln(os.Stdout, mcpbridge.Usage)
			return
		}
		os.Exit(mcpbridge.RunCLI(bridgeCfg, appVersion))
	}

	var lightTarget launchargs.OpenTarget
	var lightLaunch bool
	// screenshotLaunch：--screenshot 冷启动，程序起来后自动截一轮（见下方建窗之后）。
	var screenshotLaunch bool
	if !isAgent && !isConvert {
		if err := launchargs.ValidateGUIFlags(topArgs); err != nil {
			winutil.AttachParentConsole()
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		var launchErr error
		lightTarget, lightLaunch, launchErr = launchargs.LightTarget(os.Args[1:], "", appconfig.SingleFileLaunchMode())
		if launchErr != nil {
			winutil.AttachParentConsole()
			fmt.Fprintln(os.Stderr, launchErr)
			os.Exit(2)
		}
	}
	ensureAppDataDir()
	var bindRuntimeStderr func(*os.File) (bool, error)
	if !isConvert && !isAgent {
		bindRuntimeStderr = winutil.BindMissingRuntimeStderr
	}
	applog.Start(bindRuntimeStderr)
	defer applog.Stop()
	writeAppLog("info", "启动 CaDt-DataLens %s", appVersion)
	if exe, err := os.Executable(); err == nil {
		writeAppLog("info", "程序路径：%s", exe)
	}
	// agent 无头运行的 argv 里带着用户 prompt，不整体落日志（方案 §3.1 第 4 条：
	// 诊断只记运行标识、阶段与错误类别）。
	if isAgent {
		writeAppLog("info", "启动形态：agent 无头运行（参数与 prompt 不进日志）")
	} else {
		writeAppLog("info", "启动参数：%q", os.Args[1:])
	}

	app := NewApp()
	app.convert = convertOpts
	if isAgent {
		// agentcli.Begin 依次做：附着父控制台 → 解析参数（失败按协议写终态并退出 2）→
		// 取运行标识与私有目录（WebView2 数据随之隔离）→ 武装墙钟期限 → 读 --stdin。
		agentcli.Begin(app.agentService, os.Args[1:])
	}

	// Read-only agent queries and parse errors have returned. With the mcp build
	// Wails always starts a listener in Run: keep its protected configuration for real hosts.
	mcpserver.Bootstrap(mcpserver.Deps{DataRoot: appDataRoot(), Logf: writeAppLog})

	var singleInstance *application.SingleInstanceOptions
	if !isConvert && !isAgent {
		singleInstance = &application.SingleInstanceOptions{
			UniqueID: uniqueIDForLaunch(),
			OnSecondInstanceLaunch: func(data application.SecondInstanceData) {
				// v3 的 Args 是完整 os.Args（含 exe 路径），v2 语义是 os.Args[1:]。
				args := data.Args
				// v3 的 Args 恒为完整 os.Args（含 exe 自身路径）：无条件剥 args[0]。
				// 旧逻辑按「与运行中实例路径比对」剥——跨副本混跑（root vs build/bin，
				// 或 v2/v3）时路径不同会漏剥，把 exe 自己当打开目标塞进二进制查看器
				//（用户实测复现）。
				if len(args) > 0 {
					args = args[1:]
				}
				app.light.Launches.Submit(func() {
					defer func() {
						if r := recover(); r != nil {
							writeAppLog("error", "二次启动投递失败：%T", r)
						}
					}()
					app.secondInstance(args, data.WorkingDir)
				})
			},
		}
	}

	wailsApp = application.New(application.Options{
		Name:        "CaDt-DataLens",
		Description: "轻量级多格式数据查看与编辑器",
		Services: []application.Service{
			application.NewService(app),
		},
		Assets: application.AssetOptions{
			// 截图冻结帧路由（internal/screencap，/__capture/<token>.png）裹在静态资源服务器外面、
			// 所有中间件里面：token 只在一轮截图内有效，帧字节走这里而不进全窗口广播的事件。
			Handler: app.screenCap.Middleware(application.BundledAssetFileServer(assets)),
			// runtimeguard 在链首：/wails/runtime 只放行应用自身源的主文档，内嵌 frame 的盲调到不了绑定。
			// 当前 WebView2 上浏览器自身也会拦（本地网络访问检查），这层是不依赖浏览器版本的明确边界，
			// 见 internal/runtimeguard；previewassets 再拦 /__local/。TestRuntimeGuardWired 钉住下面这段。
			Middleware: func(next http.Handler) http.Handler {
				return runtimeguard.New(runtimeguard.Deps{Logf: writeAppLog})(previewassets.Middleware(next))
			},
		},
		SingleInstance: singleInstance,
		Windows: application.WindowsOptions{
			WebviewUserDataPath: webviewDataPath(),
			// 迷你菜单禁用（v3 原生选项，自动与上游 feature 合并）；见 disableMiniMenu 注释。
			DisabledFeatures: []string{"msWebOOUI", "msPdfOOUI", "msEdgeMiniMenu", "msEdgeTextSelectionMenu"},
			// 临时调试辅助：CADT_CDP_PORT 非空时给 WebView2 开远程调试口（仅供自动化排查用）
			AdditionalBrowserArgs: cdpDebugArgs(),
		},
		ErrorHandler: func(err error) {
			writeAppLog("error", "wails v3：%v", err)
		},
	})

	// 首个窗口：按启动参数决定形态（主窗口 / AI 浮窗 / 调试控制台）。
	primary := windowSpec{Name: "main", Mode: windowModeMain}
	if isAgent {
		primary = windowSpec{Name: "agent", Mode: windowModeMain, Harness: true}
	} else if !isConvert {
		// --screenshot 冷启动（程序没在跑）：与 --tray 同款在后台起来——不闪主窗口，稍后截一次；
		// 托盘不可用就正常显示主窗口。转发场景在 application.New() 里就退出了，走不到这里。
		screenshotLaunch = launchargs.HasFlag(topArgs, "--screenshot")
		primary.StartHidden = (launchargs.HasFlag(topArgs, "--tray") || screenshotLaunch) && traySupported()
		primary.Targets = launchargs.ParseOpenTargets(topArgs)
		primary.SessionID = launchargs.ParseAISessionArg(topArgs)
		primary.SettingsPane = launchargs.ParseOpenSettingsArg(topArgs)
		primary.MemoLocator = launchargs.ParseMemoLocatorArg(topArgs)
		primary.Harness = launchargs.ParseHarness(topArgs)
		if hasArg("--ai-float") {
			primary.Name, primary.Mode = "float", windowModeFloat
		}
		if hasArg("--debug-console") {
			primary.Name, primary.Mode = "debug", windowModeDebug
		}
	}
	if lightLaunch {
		primary.Mode = windowreg.ModeLightEdit
	}
	// 崩溃自愈 + 会话存活标记：必须放在 application.New 之后——转发场景在 New 里就
	// os.Exit，绝不能让转发进程抢走遗留标记去清理（运行中的主实例还占着这些缓存）。
	// 自愈可能把 webview-cache 转成 pending，随即在 WebView2 起来前执行掉。
	if !isConvert && !isAgent {
		app.crashRecovery.RunAppSegment()
		app.applyPendingStorageCleanup()
		if err := crashrecovery.MarkAlive(string(primary.Mode), applog.FilePath()); err == nil {
			defer crashrecovery.MarkExited()
		} else {
			writeAppLog("warn", "会话存活标记写入失败（本次异常退出将无法触发自愈）：%v", err)
		}
	}

	if !isConvert && !isAgent && launchargs.HasFlag(topArgs, "--quit") {
		// --quit 只对「已有运行实例」有意义：转发场景在 application.New() 里就
		// os.Exit 了；走到这里说明本进程成了主实例而目标应用没在跑——不建窗口，
		// 短定时器直接退出，避免冷启动闪一个完整窗口再被脚本强杀。
		time.AfterFunc(300*time.Millisecond, wailsApp.Quit)
	} else if lightLaunch {
		if err := app.externalLightEditor(lightTarget); err != nil {
			writeAppLog("warn", "轻量启动失败，改用主窗口：%v", err)
			app.openMainWindow(windowSpec{Name: "main", Targets: []launchargs.OpenTarget{lightTarget}})
		}
	} else {
		if !isAgent && !isConvert && !primary.Harness && primary.Mode == windowModeMain {
			if err := autostart.Reconcile(app.autoStartService); err != nil {
				writeAppLog("warn", "检查自启动设置失败：%v", err)
			}
		}
		w := app.createWindow(primary)
		if screenshotLaunch {
			// 等启动期最忙的一段过去再截。抓的是触发那一刻的屏幕——遮罩晚一点出现，内容不会丢；
			// 抓帧与建遮罩窗都在后台做，不占这里。
			time.AfterFunc(1500*time.Millisecond, func() {
				if app.teardownDone.Load() {
					return
				}
				if err := app.ScreenCaptureStart(); err != nil {
					writeAppLog("warn", "启动截图没能开始：%v", err)
				}
			})
		}
		if primary.StartHidden {
			app.showTray()
			// Explorer can be unavailable at sign-in. Never leave a hidden,
			// unreachable process if the notification icon could not be added.
			icon := app.tray
			time.AfterFunc(8*time.Second, func() {
				if app.teardownDone.Load() || icon.Visible() {
					return
				}
				st := app.winReg.Get(primary.Name)
				if st == nil || st.ForceClosed() || st.Window() != w || w.IsVisible() {
					return
				}
				writeAppLog("warn", "登录启动时托盘不可用，显示主窗口")
				icon.Hide()
				app.applyTrayGeometry(w)
				w.Show()
			})
		}
	}
	app.light.Launches.Start()
	if !isConvert && !isAgent {
		stopReviewMaintenance := sessionstore.StartReviewMaintenance(app.Service)
		defer stopReviewMaintenance()
	}

	// 进出主消息循环各留一条带时间戳的日志：进程若在 Run 内部被原生层硬终止
	// （WebView2/Chromium OOM、外部强杀），只有「进入」没有「返回」，据此可区分
	// 「Run 内部终止」与「正常/错误返回」——原生层终止既无 panic 堆栈也无 WER。
	writeAppLog("info", "进入 wails.Run 主消息循环")
	err := wailsApp.Run()
	// 应用退出：取消全部在飞搜索任务（包级函数，不向前端暴露生命周期绑定）。
	search.CancelAllSearches(app.Searcher)
	if err != nil {
		writeAppLog("error", "wails.Run 已返回（错误）：%v", err)
		// 启动期失败（如 MCP 变体端口被抢）不能静默 exit 0：调用方/启动器需要失败信号。
		if isAgent {
			// 无头形态下这就是 startup_error：给出协议对象与非零码，别让脚本只看到空输出。
			agentcli.SettleLocal(app.agentService, agentcli.StatusStartupError, err.Error())
			code := agentcli.ExitCode(app.agentService)
			agentcli.Cleanup(app.agentService)
			os.Exit(code)
		}
		if isConvert {
			_, _ = app.stopConvert("转换中断：宿主运行失败")
			fmt.Fprintln(os.Stderr, err)
		}
		os.Exit(1)
	}
	writeAppLog("info", "wails.Run 已返回（正常）")
	// 兜底落盘：正常路径在最后一个窗口的 WindowClosing 钩子里已经 flush，
	// 这里覆盖非关窗退出（托盘退出/外部结束）时防抖计时器还没到点的情况。
	app.geom.flush()
	if isConvert {
		code, _ := app.stopConvert("转换中断：窗口已关闭")
		os.Exit(code)
	}
	if isAgent {
		// 消息循环正常返回却没有终态 = 窗口意外关闭（前端没跑完就被关掉）。
		agentcli.EnsureSettled(app.agentService, "窗口已退出，但没有收到回合终态")
		agentcli.Cleanup(app.agentService)
		os.Exit(agentcli.ExitCode(app.agentService))
	}
}
