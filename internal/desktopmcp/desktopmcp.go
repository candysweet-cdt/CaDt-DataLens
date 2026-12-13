// desktopmcp：桌面控制（windows-mcp）的内嵌分发层——wheel 随 exe 携带，运行时按需释放。
//
// 体积口径（用户裁决）：只内嵌 wheel（306 KB）；Python 3.14 解释器与 21 个
// 第三方依赖（约 197 MB）不内嵌，首次安装由 uv 下载——外部工具页的进度条盖的正是这一段。
// 内嵌而不是让 uvx 从 PyPI 现拉，为的是三件事：版本可复现（sha256 固定）、离线可修、
// 将来给上游打补丁（Snapshot 按窗口过滤等）时随 exe 一起走，见 docs/mcp-desktop/NOTICE.md。
//
// 纯引擎：不 import main、不碰 App；进度上报与事件推送由调用方注入（根壳 mcp_desktop_app.go）。
package desktopmcp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
	"datalens/internal/mcp"
)

const (
	// Version 内嵌的 windows-mcp 版本（写进释放目录名）。+pN 是本仓库的本地补丁版本：
	// 在 0.8.9 基础上加了 Snapshot 的 window 过滤、Type 的无坐标输入与 Find 工具（+p1–p3），
	// +p4 起 Find 匹配不唯一时不点击、WaitFor(active_window) 不再每轮建树，
	// +p5 起没下发过编号的 label= 被拒、Find 带 window= 时先按原生标题筛窗口（见 docs/mcp-desktop/NOTICE.md）。
	Version = "0.8.9+p5"
	// ServerName 桌面服务器在 mcp.json 里的名字（前端 DESKTOP_MCP_SERVER 必须一致）。
	ServerName = "windows"
	// WheelName 内嵌 wheel 的文件名（tools/pack-desktop-wheel.py 的产物）。
	WheelName = "windows_mcp-0.8.9+p5-py3-none-any.whl"
	// wheelEmbedPath 是它在 embed.FS 里的路径（相对仓库根）。
	wheelEmbedPath = "docs/mcp-desktop/" + WheelName
	// startupTimeoutMs 首次启动容得下 uv 下载解释器；缓存命中后大值无害。
	startupTimeoutMs = 600000
)

// Embedded 随 exe 分发的 docs/mcp-desktop 资源（根壳 desktop_mcp.go 注入）。
var Embedded fs.FS

// 日志出口随 Deps 注入（根壳构造 desktopmcp.Deps）；未注入时静默。

// ToolInfo 一个上游工具的名字与风险标注。
// Risk 只用于设置页给用户提示，不参与授权判定——真正能不能用仍由
// enabledTools（应用侧勾选）+ 会话授权 + 控制模式三道闸决定。
type ToolInfo struct {
	Name string `json:"name"`
	Risk string `json:"risk,omitempty"` // "" 常规 / "high" 可执行命令或改系统
	Note string `json:"note,omitempty"`
}

// AllTools 是 windows-mcp 0.8.9 注册的全部工具（tools/__init__.py 的 13 个模块）。
// 顺序按「观察 → 输入 → 页面 → 系统」排列，设置页直接照这个顺序渲染开关。
// 与上游不一致时由 desktopmcp_test.go 的清单一致性用例兜住（改上游版本必须同步这张表）。
var AllTools = []ToolInfo{
	{Name: "Snapshot", Note: "屏幕截图 + 可交互元素树"},
	{Name: "Screenshot", Note: "纯截图，不提取元素"},
	{Name: "DisplayInventory", Note: "显示器清单与坐标系"},
	{Name: "Click", Note: "点击 / 双击 / 右键"},
	{Name: "Type", Note: "输入文本（可按元素编号定位）"},
	{Name: "Scroll", Note: "滚动"},
	{Name: "Move", Note: "移动指针 / 拖拽"},
	{Name: "Shortcut", Note: "键盘快捷键"},
	{Name: "Wait", Note: "固定时长等待"},
	{Name: "WaitFor", Note: "等元素 / 窗口 / 文本出现"},
	{Name: "Find", Note: "按名字找元素并直接点击 / 输入"},
	{Name: "Clipboard", Risk: "high", Note: "读写系统剪贴板"},
	{Name: "Scrape", Note: "抓取网页正文（可选当前页 DOM）"},
	{Name: "MultiSelect", Note: "批量点选"},
	{Name: "MultiEdit", Risk: "high", Note: "批量填充输入框"},
	{Name: "App", Risk: "high", Note: "启动程序 / 切换与调整窗口"},
	{Name: "Notification", Risk: "high", Note: "弹系统通知"},
	{Name: "Process", Risk: "high", Note: "进程列表与结束进程"},
	{Name: "PowerShell", Risk: "high", Note: "执行任意 PowerShell 脚本"},
	{Name: "FileSystem", Risk: "high", Note: "读写任意路径文件"},
	{Name: "Registry", Risk: "high", Note: "读写注册表"},
	{Name: "ControlStatus", Note: "上游的接管状态查询"},
}

// ToolNames 全部工具名（默认勾选清单）。
func ToolNames() []string {
	out := make([]string, 0, len(AllTools))
	for _, tool := range AllTools {
		out = append(out, tool.Name)
	}
	return out
}

// HasTool 判断名字是否在上游清单里（前端保存勾选时的兜底校验）。
func HasTool(name string) bool {
	for _, tool := range AllTools {
		if tool.Name == name {
			return true
		}
	}
	return false
}

// testRootOverride 仅供测试把释放根指向 t.TempDir()（生产恒为空，走 rootDir 正常解析）。
// 自愈的真实行为（按配置里的旧路径补回文件）必须能测，否则 H1 那类缺陷没有护栏。
var testRootOverride string

// rootDir 释放根：与 mcp.json 同目录（对齐 internal/mcpsamples 的口径）。
func rootDir() string {
	if testRootOverride != "" {
		return testRootOverride
	}
	return appdata.Root()
}

// WheelDir 当前版本的释放目录。
func WheelDir() string {
	root := rootDir()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "builtin-desktop-mcp", Version)
}

// WheelPath 释放后的 wheel 绝对路径（不保证存在）。
func WheelPath() string {
	dir := WheelDir()
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, WheelName)
}

// EnsureWheel 把内嵌 wheel 释放到数据目录（内容一致则跳过），返回绝对路径。
func EnsureWheel() (string, error) {
	path := WheelPath()
	if path == "" {
		return "", appdata.ErrNoRoot
	}
	return path, writeEmbeddedWheel(path)
}

// ServerConfig 生成 mcp.json 里的桌面 server 行。
// 命令用 uvx --from <内置 wheel>：代码来源固定，依赖仍按 uv 缓存解析（首次下载）。
// EnabledTools 默认全选（用户要求：装好即可用，再逐项取消）；空数组语义是「一个都不给」，
// 所以这里必须显式写全。
func ServerConfig(wheelPath string) mcp.MCPServerConfig {
	enabled := true
	return mcp.MCPServerConfig{
		Command:          "uvx",
		Args:             []string{"--from", wheelPath, "windows-mcp", "serve", "--no-control"},
		Env:              defaultEnv(),
		Enabled:          &enabled,
		EnabledTools:     ToolNames(),
		StartupTimeoutMs: startupTimeoutMs,
		Notes:            serverNotes(),
	}
}

// defaultEnv 上游默认值：截图缩放 0.75、关掉接管闪屏与低级键盘钩子、关遥测。
func defaultEnv() map[string]string {
	return map[string]string{
		"WINDOWS_MCP_SCREENSHOT_SCALE":   "0.75",
		"WINDOWS_MCP_DISABLE_FLASH":      "1",
		"WINDOWS_MCP_SCREENSHOT_BACKEND": "auto",
		"WINDOWS_MCP_MAX_TREE_ELEMENTS":  "500",
		"WINDOWS_MCP_WATCHDOG":           "off",
		"ANONYMIZED_TELEMETRY":           "false",
	}
}

// serverNotes 注入系统提示词的 <mcp_server_notes>：写清边界、默认使用约定与首次启动耗时。
// 「怎么观察」这一段与 wheel 里的工具描述、系统提示词的桌面工具链（ai-tool-defs.ts）说的是
// 同一套约定，三处要一起改——只改工具描述会被系统提示词里的旧工具链抵消。
// 改这里的文案时，把旧文案登记进 builtinNotes，否则老配置里的旧约定会被当成用户手写的而留下。
func serverNotes() string {
	return strings.Join([]string{
		"桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化，工具在用户开启会话授权并进入控制模式后才可用。",
		"目标窗口和控件名称明确时直接 Find(window=…, query=…, exact=true, action=\"click\")，不必先 Snapshot；",
		"要看布局或控件坐标用 Snapshot(window=…)，只对目标窗口建树，文本里列出控件名称和屏幕坐标（Click/Type 用 loc=[x,y]）。",
		"label=编号 只在 Snapshot(window=…, use_vision=True) 返回带标注截图之后才可用——编号画在那张图上，文本树里没有；没见过截图就传的编号会被拒绝，不会执行；",
		"只看画面用 Screenshot（可用 display=[0] 选显示器、region=[left,top,right,bottom] 只截一块）。Screenshot / Snapshot 返回的画面会自动附进对话，直接看图作答，不必再调 read_image；",
		"带 save_path 的调用只存文件不附图，需要看时再用 read_image 打开文本里给出的路径。",
		"等某个窗口切到前台用 WaitFor(condition=\"active_window\", window_name=…)，不要循环 Snapshot。",
		"删除、发送、确认这类不可逆的按钮，先 Find(action=\"list\") 确认只有一个匹配再点。",
		"页面内容用 Scrape(use_dom=True) 取正文。",
		"首次启动 uv 会下载 Python 3.14 解释器与依赖（约 100–190 MB，耗时数分钟，启动超时已放宽到 10 分钟）。",
		"凡是可执行命令或改系统的工具（PowerShell / FileSystem / Registry / Process / App）默认由用户按需勾选；",
		"只操作用户明确要求的目标窗口，一次任务结束就停，并调 windows_control_mode 退出交还控制权。",
	}, "")
}

// builtinNotes 是内置默认使用约定的历次全文（旧 → 新，末条是当前版本）。
// MCPDesktopPlan 把它交给前端的「更新配置」：只有仍等于其中某一条的 notes 才换成当前默认，
// 用户自己写过、或在默认文案上改过的 notes 一律保留。新文案只往末尾追加，旧条目不要删——
// 删了，停在那一版上没更新过配置的用户，升级时旧约定就会被当成手写的而一直留着。
var builtinNotes = []string{
	// +p3 及之前：按「先 Snapshot 再操作」写的，没有 Find / WaitFor 的用法。
	strings.Join([]string{
		"桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化，工具在用户开启会话授权并进入控制模式后才可用。",
		"想知道屏幕上是什么：Screenshot（纯截图，可用 display=[0] 选显示器、region=[left,top,right,bottom] 只截一块）",
		"或 Snapshot(use_vision=True)（连可交互元素一起给，元素带编号，Click/Type/Scroll 传 label=编号 比坐标稳）。",
		"页面内容用 Scrape(use_dom=True) 取正文。宿主会把返回的图片存成 PNG 并在文本里给出绝对路径，用 read_image 打开即可看到画面。",
		"首次启动 uv 会下载 Python 3.14 解释器与依赖（约 100–190 MB，耗时数分钟，启动超时已放宽到 10 分钟）。",
		"凡是可执行命令或改系统的工具（PowerShell / FileSystem / Registry / Process / App）默认由用户按需勾选；",
		"只操作用户明确要求的目标窗口，一次任务结束就停，并调 windows_control_mode 退出交还控制权。",
	}, ""),
	// +p4：一期的约定。以为文本快照里的元素带编号（编号其实只画在带标注的截图上，模型照这句话
	// 猜编号，label=0 落在标题栏的关闭按钮上），并且要模型再调 read_image 才能看到画面。
	strings.Join([]string{
		"桌面控制（Computer Use）：第三方原生窗口的 GUI 自动化，工具在用户开启会话授权并进入控制模式后才可用。",
		"目标窗口和控件名称明确时直接 Find(window=…, query=…, exact=true, action=\"click\")，不必先 Snapshot；",
		"需要控件编号或看布局时用 Snapshot(window=…)，只对目标窗口建树（元素带编号，Click/Type/Scroll 传 label=编号 比坐标稳）；",
		"只看画面用 Screenshot（可用 display=[0] 选显示器、region=[left,top,right,bottom] 只截一块）。",
		"等某个窗口切到前台用 WaitFor(condition=\"active_window\", window_name=…)，不要循环 Snapshot。",
		"删除、发送、确认这类不可逆的按钮，先 Find(action=\"list\") 确认只有一个匹配再点。",
		"页面内容用 Scrape(use_dom=True) 取正文。宿主会把返回的图片存成 PNG 并在文本里给出绝对路径，用 read_image 打开即可看到画面。",
		"首次启动 uv 会下载 Python 3.14 解释器与依赖（约 100–190 MB，耗时数分钟，启动超时已放宽到 10 分钟）。",
		"凡是可执行命令或改系统的工具（PowerShell / FileSystem / Registry / Process / App）默认由用户按需勾选；",
		"只操作用户明确要求的目标窗口，一次任务结束就停，并调 windows_control_mode 退出交还控制权。",
	}, ""),
	serverNotes(),
}

// Plan 给设置页与诊断用的只读快照（配置行、工具清单、wheel 状态）。
type Plan struct {
	WorkerTools      []ToolInfo `json:"workerTools,omitempty"`
	Version          string     `json:"version"`
	ServerName       string     `json:"serverName"`
	WheelPath        string     `json:"wheelPath"`
	WheelReady       bool       `json:"wheelReady"`
	Command          string     `json:"command"`
	Args             []string   `json:"args"`
	EnabledTools     []string   `json:"enabledTools"`
	StartupTimeoutMs int        `json:"startupTimeoutMs"`
	Notes            string     `json:"notes"`
	BuiltinNotes     []string   `json:"builtinNotes"`
	Tools            []ToolInfo `json:"tools"`
}

// BuildPlan 生成只读计划（不释放 wheel、不起进程）。
func BuildPlan() Plan {
	path := WheelPath()
	ready := false
	if path != "" {
		if _, err := os.Stat(path); err == nil {
			ready = true
		}
	}
	cfg := ServerConfig(path)
	tools := make([]ToolInfo, len(AllTools))
	copy(tools, AllTools)
	return Plan{
		WorkerTools:      workerCatalog(),
		Version:          Version,
		ServerName:       ServerName,
		WheelPath:        path,
		WheelReady:       ready,
		Command:          cfg.Command,
		Args:             cfg.Args,
		EnabledTools:     cfg.EnabledTools,
		StartupTimeoutMs: cfg.StartupTimeoutMs,
		Notes:            cfg.Notes,
		BuiltinNotes:     append([]string(nil), builtinNotes...),
		Tools:            tools,
	}
}

// Progress 安装进度：Percent 是阶段估算（下载无法拿到真实字节比），Line 是上游日志尾行。
type Progress struct {
	Stage   string `json:"stage"`
	Detail  string `json:"detail,omitempty"`
	Percent int    `json:"percent"`
	Line    string `json:"line,omitempty"`
}

const (
	StageWheel = "release"
	StageUV    = "uv"
	StageWarm  = "warm"
	StageDone  = "done"
)

// Install 释放 wheel → 确保 uv 可用 → 预热依赖（下载 Python 与依赖）。report 可为 nil。
// 返回人类可读的步骤清单；错误原样上抛（调用方翻译成前端文案）。
func Install(ctx context.Context, report func(Progress)) ([]string, error) {
	emit := func(p Progress) {
		if report != nil {
			report(p)
		}
	}
	steps := make([]string, 0, 3)

	emit(Progress{Stage: StageWheel, Detail: "释放内置桌面组件", Percent: 4})
	path, err := EnsureWheel()
	if err != nil {
		return steps, err
	}
	steps = append(steps, "释放内置组件 windows-mcp "+Version)
	emit(Progress{Stage: StageWheel, Detail: "内置组件已就绪", Percent: 10})

	platformSteps, err := installPlatform(ctx, path, emit)
	steps = append(steps, platformSteps...)
	if err != nil {
		return steps, err
	}
	emit(Progress{Stage: StageDone, Detail: "安装完成", Percent: 100})
	return steps, nil
}

// EnsureServerWheel 是 mcp.PrepareServer 的组合实现之一：每次 spawn 前自愈。
//
// 关键点（审查 H1）：补回的是**配置里实际指向的那个路径**，不是当前版本
// 的默认路径。spawn 时执行的是 cfg.Args（internal/mcp/mcp_client.go 的 exec.Command），
// 而 PrepareServer 契约只读 cfg、不改配置；所以版本升级后 mcp.json 仍指旧目录时，
// 只补「当前版本路径」是无用的——server 照旧按旧路径启动并失败。
func EnsureServerWheel(cfg mcp.MCPServerConfig, deps Deps) {
	path := ourWheelPath(cfg)
	if path == "" {
		return
	}
	if _, err := os.Stat(path); err == nil {
		return
	}
	if err := writeEmbeddedWheel(path); err != nil {
		deps.logf("warn", "内置桌面组件补回失败（%s）：%v", path, err)
		return
	}
	deps.logf("info", "内置桌面组件已补回：%s", path)
}

// ourWheelPath 从 args 里取 --from 指向的 wheel 路径，且必须落在我们自己的释放根下。
// 返回空串表示这不是我们管理的行（用户自备的 windows-mcp 配置一律不碰）。
func ourWheelPath(cfg mcp.MCPServerConfig) string {
	base, err := filepath.Abs(filepath.Join(rootDir(), "builtin-desktop-mcp"))
	if err != nil {
		return ""
	}
	for i, arg := range cfg.Args {
		if strings.TrimSpace(arg) != "--from" || i+1 >= len(cfg.Args) {
			continue
		}
		raw := strings.TrimSpace(cfg.Args[i+1])
		if raw == "" {
			continue
		}
		abs, absErr := filepath.Abs(raw)
		if absErr != nil {
			continue
		}
		if strings.HasPrefix(strings.ToLower(abs), strings.ToLower(base)+string(os.PathSeparator)) {
			return abs
		}
	}
	return ""
}

// isOurConfig 判断某行是否由本应用管理（自愈与诊断用）。
func isOurConfig(cfg mcp.MCPServerConfig) bool {
	return ourWheelPath(cfg) != ""
}

// writeEmbeddedWheel 把内嵌 wheel 写到指定路径（内容一致则跳过）。
// 与 EnsureWheel 的区别：路径由调用方给，用于补回配置里指向的旧版本目录。
func writeEmbeddedWheel(path string) error {
	if Embedded == nil {
		// 资源未注入（init 顺序变化 / 单元测试）时要返回错误而不是 panic：
		// fs.ReadFile(nil, …) 会 nil pointer dereference，把整个自愈链拖崩。
		return errors.New("内置桌面组件资源未注入")
	}
	raw, err := fs.ReadFile(Embedded, wheelEmbedPath)
	if err != nil {
		return fmt.Errorf("内置桌面组件缺失：%w", err)
	}
	if existing, readErr := os.ReadFile(path); readErr == nil && bytes.Equal(existing, raw) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return atomfile.WriteFileAtomicMode(path, raw, 0o644)
}

func (d Deps) logf(level, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}
