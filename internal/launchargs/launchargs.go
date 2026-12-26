// launchargs：启动参数解析 —— 打开目标（文件:行:列）、设置页、AI 会话与开关判定。
package launchargs

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// OpenTarget 启动时要打开的文件或目录；行列从 1 开始，0 表示未指定。
type OpenTarget struct {
	Path   string `json:"path"`
	Line   int    `json:"line,omitempty"`
	Column int    `json:"column,omitempty"`
}

// TopLevelUsage 顶层帮助文本的 GUI 启动部分（main.go 拼接 convertcli.Usage /
// patchcli.Usage 后随 --help 打印）。新增开关时同步这里——cli_help_guard_test.go
// 会对源码开关字面量与本文本做双向对账。
const TopLevelUsage = `CaDt-DataLens —— 轻量级多格式数据查看与编辑器
用法：
  CaDt-DataLens.exe [文件[:行[:列]]...] [开关]
  CaDt-DataLens.exe <headless 子命令>（见文末）

打开定位：
  文件[:行[:列]]           打开文件并定位（行列从 1 开始，列可省略；目录按工作区打开）
  --line N / -l N          行号（作用于紧随其后的那个路径；其后无路径时作用于最后一个路径）
  --column N / -c N        列号（同上）
  --goto / -g              VS Code 风格标记，仅作兼容可省略
  --new-window             强制新完整窗口（默认复用已有窗口加标签页）
  --light                  轻量编辑窗口；仅接受一个本地普通文件，不与其他专用入口组合
  --full                   此次使用完整界面，覆盖单文件默认设置
  --open-settings=<pane>   打开设置页指定 pane（如 --open-settings=ai）
  --ai-session=<id>        打开指定 AI 会话；运行中转发到会话所属工作区的窗口
  --memo=<locator>         打开便签定位点（cadt-memo://<workspace|global>/<block|item>/<id>）

窗口形态：
  --ai-float               只开 AI 浮窗
  --debug-console          只开调试控制台
  --harness                主窗口按 harness 形态启动（不恢复上次工作区，工作区由会话各自绑定）
  --tray                   登录后启动到系统托盘（Windows，单独使用）
  --quit                   优雅退出已运行的实例（无实例时静默退出，不闪窗）
  --screenshot             立即截一轮屏幕截图（单独使用；程序没在跑时先在后台起来再截，方便启动器绑定）

其他：
  --desktop-worker         内部桌面执行器，仅接受标准输入输出管道，不启动界面
  --version / -v           打印版本号
  --help / -h              打印本帮助

裸启动（无参数）以当前目录为工作区打开；双击 exe 启动走欢迎页。
程序已在运行时，GUI 参数经单实例转发到现有窗口。
headless 子命令：agent（AI 回合与配置查询）、mcp-bridge（工具桥）、--convert（格式互转）、--check-patch / --apply-patch / --revert-patch（补丁）、
--integrate / --unintegrate（安装包系统集成，由安装包调用）。`

// ValidateGUIFlags 仅用于首次命令行分发；内部转发仍使用宽松的 ParseOpenTargets。
func ValidateGUIFlags(args []string) error {
	if err := validateGUIFlags(args); err != nil {
		return err
	}
	if HasFlag(args, "--light") {
		_, _, err := selectLightTarget(args, "", "")
		return err
	}
	return nil
}

func validateGUIFlags(args []string) error {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		key, value, inline := strings.Cut(arg, "=")
		switch key {
		case "-l", "-c", "--line", "--column":
			if inline && (key == "-l" || key == "-c") {
				return fmt.Errorf("%s 需要用空格传值", key)
			}
			if !inline {
				i++
				if i >= len(args) {
					return fmt.Errorf("%s 缺少取值", key)
				}
				value = args[i]
			}
			if positiveInt(value) == 0 {
				return fmt.Errorf("%s 需要正整数", key)
			}
		case "--open-settings", "--ai-session", "--memo":
			if !inline || strings.TrimSpace(value) == "" {
				return fmt.Errorf("%s 需要用等号传入非空值", key)
			}
		case "--goto", "-g", "--new-window", "--ai-float", "--debug-console", "--harness", "--quit", "--tray", "--light", "--full", "--screenshot":
			if inline {
				return fmt.Errorf("%s 不接受附加值", key)
			}
		default:
			return fmt.Errorf("未知参数：%s，请用 --help 查看用法", key)
		}
	}
	light, full := HasFlag(args, "--light"), HasFlag(args, "--full")
	if light && full {
		return fmt.Errorf("--light 与 --full 不能同时使用")
	}
	if light {
		if flag := dedicatedLaunchFlag(args, false); flag != "" {
			return fmt.Errorf("--light 与 %s 不能同时使用", flag)
		}
	}
	if full {
		if flag := dedicatedLaunchFlag(args, true); flag != "" {
			return fmt.Errorf("--full 与 %s 不能同时使用", flag)
		}
	}
	if HasFlag(args, "--tray") && len(args) > 1 {
		return fmt.Errorf("--tray 必须单独使用")
	}
	if HasFlag(args, "--quit") && len(args) > 1 {
		return fmt.Errorf("--quit 必须单独使用")
	}
	if HasFlag(args, "--screenshot") && len(args) > 1 {
		return fmt.Errorf("--screenshot 必须单独使用")
	}
	if HasFlag(args, "--ai-float") && HasFlag(args, "--debug-console") {
		return fmt.Errorf("--ai-float 与 --debug-console 不能同时使用")
	}
	return nil
}

// ParseOpenSettingsArg 解析 --open-settings=<pane>，没有则返回空串。
func ParseOpenSettingsArg(args []string) string {
	for _, arg := range args {
		arg = strings.TrimSpace(arg)
		if strings.HasPrefix(arg, "--open-settings=") {
			return strings.TrimPrefix(arg, "--open-settings=")
		}
	}
	return ""
}

// ParseMemoLocatorArg 解析 --memo=<locator>（cadt-memo://scope/kind/id），没有则返回空串。
func ParseMemoLocatorArg(args []string) string {
	for _, arg := range args {
		arg = strings.TrimSpace(arg)
		if strings.HasPrefix(arg, "--memo=") {
			return strings.TrimSpace(strings.TrimPrefix(arg, "--memo="))
		}
	}
	return ""
}

// ParseAISessionArg 解析 --ai-session=<id>，没有则返回空串。
func ParseAISessionArg(args []string) string {
	for _, arg := range args {
		arg = strings.TrimSpace(arg)
		if strings.HasPrefix(arg, "--ai-session=") {
			return strings.TrimSpace(strings.TrimPrefix(arg, "--ai-session="))
		}
	}
	return ""
}

func positiveInt(value string) int {
	n, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil || n <= 0 {
		return 0
	}
	return n
}

// splitPathLine 解析 path[:line[:column]] 形态。判定优先级：
//  1. 前缀真实存在 → path:line（现存文件/目录 + 行号，行为与历史一致）；
//  2. 前缀里还有一段正整数 → path:line:column（不要求存在）；
//  3. 都不满足但行号段是正整数 → 仍按 path:line 拆（path 不存在）——不存在
//     的目标照样进 targets 由前端报「文件不存在」，错误里是干净文件名而不是
//     带着 ":42" 后缀的原始串。仅当字面路径真实存在时走不到这里（调用方先
//     stat 整串），Windows 文件名不允许冒号，不会误拆。
func splitPathLine(arg string, exists func(string) bool) (string, int, int, bool) {
	lastColon := strings.LastIndex(arg, ":")
	if lastColon <= 0 {
		return "", 0, 0, false
	}
	line, err := strconv.Atoi(arg[lastColon+1:])
	if err != nil || line <= 0 {
		return "", 0, 0, false
	}
	prefix := arg[:lastColon]
	if exists(prefix) {
		return prefix, line, 0, true
	}
	prevColon := strings.LastIndex(prefix, ":")
	if prevColon > 0 {
		if middle, err := strconv.Atoi(prefix[prevColon+1:]); err == nil && middle > 0 {
			return prefix[:prevColon], middle, line, true
		}
	}
	return prefix, line, 0, true
}

// ParseOpenTargets 把命令行参数解析成打开目标列表（支持 path:line[:column] 与
// --line/--column/--goto 三种写法）。不存在的路径不再静默丢弃：照常进 targets，
// 由前端 openPaths 的「打开失败」flash 反馈——agent 调用打错路径时必须有失败信号。
func ParseOpenTargets(args []string) []OpenTarget { return ParseOpenTargetsAt(args, "") }

// ParseOpenTargetsAt resolves relative paths and checks suffixes using the
// sender's working directory, not the already-running host's directory.
func ParseOpenTargetsAt(args []string, workingDir string) []OpenTarget {
	return parseOpenTargetsAt(args, workingDir, false)
}

func parseOpenTargetsAt(args []string, workingDir string, localOnly bool) []OpenTarget {
	exists := func(name string) bool {
		if path, ok := pathAt(name, workingDir); ok && (!localOnly || localSinglePath(path)) {
			_, err := os.Stat(path)
			return err == nil
		}
		return false
	}
	exe, _ := os.Executable()
	targets := []OpenTarget{}
	pendingLine, pendingColumn := 0, 0
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if strings.TrimSpace(arg) == "" || strings.EqualFold(arg, exe) || arg == "--new-window" {
			continue
		}
		if arg == "--goto" || arg == "-g" {
			continue
		}
		if strings.HasPrefix(arg, "--line=") {
			pendingLine = positiveInt(strings.TrimPrefix(arg, "--line="))
			continue
		}
		if arg == "--line" || arg == "-l" {
			if i+1 < len(args) {
				i++
				pendingLine = positiveInt(args[i])
			}
			continue
		}
		if strings.HasPrefix(arg, "--column=") {
			pendingColumn = positiveInt(strings.TrimPrefix(arg, "--column="))
			continue
		}
		if arg == "--column" || arg == "-c" {
			if i+1 < len(args) {
				i++
				pendingColumn = positiveInt(args[i])
			}
			continue
		}
		if strings.HasPrefix(arg, "-") {
			continue
		}
		path := arg
		line, column := pendingLine, pendingColumn
		if !exists(path) {
			if p, l, c, ok := splitPathLine(arg, exists); ok {
				path = p
				line = l
				if c > 0 {
					column = c
				}
			}
		}
		if absolute, ok := pathAt(path, workingDir); ok {
			path = absolute
		}
		targets = append(targets, OpenTarget{Path: path, Line: line, Column: column})
		pendingLine, pendingColumn = 0, 0
	}
	if len(targets) > 0 {
		last := &targets[len(targets)-1]
		if pendingLine > 0 && last.Line == 0 {
			last.Line = pendingLine
		}
		if pendingColumn > 0 && last.Column == 0 {
			last.Column = pendingColumn
		}
	}
	return targets
}

// StartupCwdTarget 裸启动（无参数）时把当前目录作为工作区打开；
// 双击 exe 启动时 CWD 等于 exe 目录，此时返回空（走欢迎页）。
func StartupCwdTarget() []OpenTarget { return StartupCwdTargetAt("") }

func StartupCwdTargetAt(wd string) []OpenTarget {
	if wd == "" {
		wd, _ = os.Getwd()
	}
	if !filepath.IsAbs(wd) {
		return nil
	}
	if exe, exeErr := os.Executable(); exeErr == nil && exe != "" {
		if strings.EqualFold(filepath.Dir(exe), filepath.Clean(wd)) {
			return nil
		}
	}
	info, err := os.Stat(wd)
	if err != nil || !info.IsDir() {
		return nil
	}
	return []OpenTarget{{Path: wd}}
}

// HasFlag 判断参数里是否带有某个开关（独立窗口/调试控制台等）。
func HasFlag(args []string, flag string) bool {
	for _, arg := range args {
		if arg == flag {
			return true
		}
	}
	return false
}

// ParseHarness 判定 --harness（无值布尔开关，与 --ai-float / --debug-console 同款）。
// harness 形态：主窗口不恢复上次工作区，工作区由各会话自己绑定（见
// docs/finished-plans/agent-host-platform.md §S3）。前端消费它的入口在批次 F。
func ParseHarness(args []string) bool {
	return HasFlag(args, "--harness")
}
