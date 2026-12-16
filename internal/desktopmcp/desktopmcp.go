// desktopmcp：内置桌面执行器的配置层——工具清单、运行时合成的 windows 来源行、设置页只读快照。
//
// 执行器本体在 tools/desktop-probe/engine（手写 UIA COM vtable + Win32），随同一个 exe 以
// --desktop-worker 起独立子进程，经 stdio 接入 MCP 管理器。本包不认识 UIA，只回答三件事：
// 有哪些工具、这一行的命令长什么样、某次调用的结果图能不能直接给模型看。
// 程序路径每次按宿主位置解析，不写进配置；用户在 tools.json 里保存的只有开关与工具勾选
// （见 toolconfig.DesktopGo）。
//
// 只有 Go 一个执行器：此前随 exe 内嵌的 Python 执行器（windows-mcp wheel 与 uv 安装链）
// 已移除。老配置里它留下的来源行只用于识别，不再启动，见 ManagedDesktopPython。
//
// 纯引擎：不 import main、不碰 App。
package desktopmcp

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"datalens/internal/appdata"
	"datalens/internal/mcp"
)

// ServerName 桌面执行器在 MCP 配置里的来源名（前端 DESKTOP_MCP_SERVER 必须一致）。
const ServerName = "windows"

// ToolInfo 一个桌面工具的名字与风险标注。
// Risk 只用于设置页给用户提示，不参与授权判定——真正能不能用仍由
// enabledTools（应用侧勾选）+ 会话授权 + 控制模式三道闸决定。
type ToolInfo struct {
	Name string `json:"name"`
	Risk string `json:"risk,omitempty"` // "" 常规 / "high" 可改系统
	Note string `json:"note,omitempty"`
}

// workerCatalog 内置桌面执行器的全部工具。顺序即设置页的渲染顺序：先列执行器独有的语义工具，
// 再按「观察 → 输入 → 等待 → 系统」排其余的。
// 可执行命令、改注册表、读写任意路径、结束进程、弹系统通知这几类刻意不提供：它们由应用
// 自带、走审批链的 run_command 与文件工具承担，不另开无约束入口。
// 与执行器实际注册的工具是否一致由 tools/desktop-probe/engine 的契约测试守。
// 每次返回新切片：设置页拿到的快照可以随意改，不会写回这份清单。
func workerCatalog() []ToolInfo {
	if runtime.GOOS != "windows" {
		return nil
	}
	return []ToolInfo{
		{Name: "Observe", Note: "精简观察与控件引用，可显式请求视觉兜底"},
		{Name: "Act", Risk: "high", Note: "操作前台唯一控件"},
		{Name: "Verify", Note: "只读复核操作结果"},
		{Name: "Batch", Risk: "high", Note: "连续执行最多 8 步，失败即停"},
		{Name: "AppRead", Note: "只读获取前台资源管理器、浏览器或 Excel 内容"},
		{Name: "ListWindows", Note: "列出可见窗口"},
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
		{Name: "Scrape", Note: "读取浏览器可访问性树中的页面正文"},
		{Name: "MultiSelect", Note: "批量点选"},
		{Name: "MultiEdit", Risk: "high", Note: "批量填充输入框"},
		{Name: "App", Risk: "high", Note: "启动已登记应用、切换或调整窗口（默认不随执行器关闭）"},
		{Name: "ControlStatus", Note: "查看急停键与失败冷却时间"},
	}
}

// DefaultWorkerNames 默认勾选的工具：清单里的全部。桌面控制的总开关默认开启
//（没有偏好时折算 Enabled=true），用户可逐项取消或在外部工具页关掉总开关。
func DefaultWorkerNames() []string {
	var names []string
	for _, t := range workerCatalog() {
		names = append(names, t.Name)
	}
	return names
}

// WorkerConfig 按勾选清单生成运行时的 windows 来源行。命令是宿主自己的可执行文件，
// 清单外的名字一律丢弃（配置里可能留着旧执行器的工具名）。
func WorkerConfig(selected []string) (mcp.MCPServerConfig, error) {
	if runtime.GOOS != "windows" {
		return mcp.MCPServerConfig{}, errors.New("内置桌面执行器仅支持 Windows")
	}
	exe, err := os.Executable()
	if err != nil {
		return mcp.MCPServerConfig{}, err
	}
	cfg := mcp.MCPServerConfig{Command: exe, Args: []string{"--desktop-worker"}, CallTimeoutMs: 45000, CloseTimeoutMs: 1200,
		Notes: "仅操作授权的前台目标。优先 Observe、Act、Verify。未确认时只读复核，勿重放。Ctrl+Alt+F10 可紧急停止。"}
	available := map[string]bool{}
	for _, tool := range workerCatalog() {
		available[tool.Name] = true
	}
	for _, name := range selected {
		if !available[name] {
			continue
		}
		cfg.EnabledTools = append(cfg.EnabledTools, name)
		delete(available, name)
	}
	return cfg, nil
}

// Plan 给设置页与诊断用的只读快照：工具清单。不写盘、不起进程。
type Plan struct {
	WorkerTools []ToolInfo `json:"workerTools,omitempty"`
	ServerName  string     `json:"serverName"`
}

// BuildPlan 生成只读快照。非 Windows 平台清单为空，设置页据此不显示入口。
func BuildPlan() Plan {
	return Plan{WorkerTools: workerCatalog(), ServerName: ServerName}
}

// Service 是桌面执行器的绑定承载类型。
type Service struct{}

// NewService 构造绑定承载类型。
func NewService() *Service { return &Service{} }

// MCPDesktopPlan 只读快照。
func (s *Service) MCPDesktopPlan() Plan { return BuildPlan() }

// testRootOverride 仅供测试把数据根指向 t.TempDir()（生产恒为空，走 appdata.Root()）。
var testRootOverride string

func rootDir() string {
	if testRootOverride != "" {
		return testRootOverride
	}
	return appdata.Root()
}

// ManagedDesktopPython 判断一行来源是不是本应用曾经管理的内置 Python 执行器
// （uvx --from <wheel> windows-mcp …）。认三种历史形态：内置 wheel 的释放路径、不带版本与
// 带版本的 PyPI 包名——都是本应用早期的配置行写进去的。用户自己起的 windows-mcp
// （别的命令、别的包名）不算，那是他自己的工具来源。
// Python 执行器已移除，这个判定只用来把这类行与用户自备的服务区分开：前者不再启动，
// 由内置 Go 执行器接管；后者照旧按用户配置运行。
func ManagedDesktopPython(command string, args []string) bool {
	if !strings.EqualFold(command, "uvx") && !strings.EqualFold(command, "uvx.exe") {
		return false
	}
	if len(args) < 3 || args[0] != "--from" || args[2] != "windows-mcp" {
		return false
	}
	from := strings.TrimSpace(args[1])
	if from == "windows-mcp" || strings.HasPrefix(from, "windows-mcp==") {
		return true
	}
	return releasedWheelPath(from)
}

// releasedWheelPath 判断 --from 指向的是不是本应用释放目录下的安装包。
// 兄弟目录不能被前缀匹配误命中（<数据根>/builtin-desktop-mcp-evil/…）。
func releasedWheelPath(from string) bool {
	if from == "" || rootDir() == "" {
		return false
	}
	base, err := filepath.Abs(filepath.Join(rootDir(), "builtin-desktop-mcp"))
	if err != nil {
		return false
	}
	abs, err := filepath.Abs(from)
	if err != nil {
		return false
	}
	return strings.HasPrefix(strings.ToLower(abs), strings.ToLower(base)+string(os.PathSeparator))
}
