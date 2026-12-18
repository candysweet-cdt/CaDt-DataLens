// agentcli：`datalens agent` 的参数契约、终态映射、终端协议编码与单一终态仲裁。
//
// 本包是纯逻辑（不碰 Wails、不起进程、不读标准输入），根壳负责装配隐藏窗口、读 stdin、
// 跑回合并把结果交给本包编码。方案见 docs/finished-plans/cli-harness.md §4。
package agentcli

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// Usage 是 agent 子命令的帮助文本（P0b 接根分支时拼进 main.go 的 cliUsageText，
// 并把 internal/agentcli 登记进 cli_help_guard_test.go 的 cliGuardSourceDirs——
// 否则本文件里的开关字面量不与 --help 对账，守卫形同虚设）。
// Usage 是 agent 子命令的帮助文本（已拼进 main.go 的 cliUsageText，并与
// cli_help_guard_test.go 的开关双向对账——新开关漏写这里门禁直接红）。
const Usage = `AI 无头执行（独立隐藏实例，跑完直接退出）：
  CaDt-DataLens.exe agent "<prompt>" [--cwd D:\repo] [--timeout 120] [--json|--output-format text|json]
  CaDt-DataLens.exe agent --stdin [--profile <账号id>] [--model <模型id>] [--yes] [--allow-commands]
  CaDt-DataLens.exe agent --list-models
  CaDt-DataLens.exe agent --show-config [--cwd D:\repo] [--json]
  CaDt-DataLens.exe agent "<prompt>" --resume <会话id|latest> [--fork-session] [--cwd D:\repo]

权限档 --permission-mode read（缺省）/ auto / full：edit 每次写都要审批卡，无头不可用；
auto 与 full 必须 --yes，shell 另由 --allow-commands 开放，full 另需环境变量 CADT_AGENT_ALLOW_FULL=1。
--model 可写完整引用 \"账号|模型\"（管道符必须引号包住），此时不要再给 --profile。
--show-config 打印配置来源诊断（每个来源的路径 / 是否存在 / 解析错误 / 优先级 / 生效键 / 被谁盖掉 /
记忆文件是否在仓库外），只列键名与条目名，值与凭据一律不输出；一条配置坏了不影响其余来源照算。

--resume <会话id|latest> 在既有持久会话上追加一轮（运行结束不删该会话；latest = 本工作区最近更新的那条）；
--fork-session 先把该会话分叉出来再跑（源会话一字不动，分叉保留）。
续跑档位不得比会话已有档位更宽——这是无头唯一的受控写入口：只有在面板里已把该会话放到 auto / full
才可能写文件；全新运行仍固定只读。会话正被其它窗口或运行持有时返回 session_busy，不会抢租约；续跑和分叉沿用会话模型，不能另给 --model / --profile。
prompt 与 --stdin 均接受 UTF-8（允许开头 BOM），最多 1 MiB；若 prompt 以连字符开头，可放在 -- 之后。
--stdin 读到 EOF 为止；--timeout 默认为 120 秒（1..86400），覆盖输入等待、WebView 启动及回合。

退出码：0 成功；1 回合失败；2 参数错误；3 启动/配置/内部错误；4 档位未显式确认；
5 超时或被中断；6 越权、需要人工输入或会话被占用（session_busy）。`

// Status 是一次运行的终态，取值直接进终端协议的 status 字段。
type Status string

// 终态取值（与方案 §4.3 一一对应；4 由 confirmation_required 产出——档位需要 --yes 而未给）。
const (
	StatusOK                  Status = "ok"
	StatusRunError            Status = "run_error"
	StatusInvalidArgs         Status = "invalid_args"
	StatusStartupError        Status = "startup_error"
	StatusConfigError         Status = "config_error"
	StatusInternalError       Status = "internal_error"
	StatusTimeout             Status = "timeout"
	StatusInterrupted         Status = "interrupted"
	StatusPermissionDenied    Status = "permission_denied"
	StatusInteractionRequired Status = "interaction_required"
	// StatusSessionBusy 是「--resume 指向的会话正被别的窗口 / 运行持有」：调用方要能把它与
	// 「我没写对参数」区分开——前者是人手介入就好的状态，退出码同 6（需要人工处理）。
	StatusSessionBusy Status = "session_busy"
	// StatusConfirmationRequired 是「档位需要 --yes / 环境变量而未给」：与参数写错分开，
	// 脚本能区分「我没写对」和「我不敢让它写」（退出码 4）。
	StatusConfirmationRequired Status = "confirmation_required"
)

// exitCodes 是终态到进程退出码的唯一真源。
var exitCodes = map[Status]int{
	StatusOK:                   0,
	StatusRunError:             1,
	StatusInvalidArgs:          2,
	StatusStartupError:         3,
	StatusConfigError:          3,
	StatusInternalError:        3,
	StatusTimeout:              5,
	StatusInterrupted:          5,
	StatusPermissionDenied:     6,
	StatusInteractionRequired:  6,
	StatusSessionBusy:          6,
	StatusConfirmationRequired: 4,
}

// ExitCode 返回终态对应的进程退出码；未知终态按内部错误处理（不静默给 0）。
func (s Status) ExitCode() int {
	if code, ok := exitCodes[s]; ok {
		return code
	}
	return 3
}

// Known 报告取值是否是协议内的终态（窗口回报与握手数据都要过这一关）。
func (s Status) Known() bool {
	_, ok := exitCodes[s]
	return ok
}

// Options 是解析后的运行参数。RunID 与 stdin 正文不在此处产生（属根壳的 IO 职责）。
type Options struct {
	Prompt       string // 位置参数给出的 prompt；为空且 UseStdin 为真时由根壳读标准输入
	UseStdin     bool
	Cwd          string
	Permission   string
	Profile      string // AI 配置账号 id（与定时任务的 profileId 同口径）
	Model        string // 模型 id，或完整的「账号|模型」引用（与面板的 modelRef 同格式）
	TimeoutSecs  int
	OutputFormat string
	Yes          bool   // edit / auto 档的前置确认（缺 → 退出码 4）
	AllowCommand bool   // auto 档开放 shell 的独立确认
	Resume       string // --resume <会话 id|latest>：在已有持久会话上续跑（P3）
	Fork         bool   // --fork-session：先把 --resume 命中的会话分叉出来，再在分叉上续跑
	ListModels   bool   // 只列可用模型引用后退出，不建窗口
	ShowConfig   bool   // 只输出配置来源诊断后退出，不建窗口、不跑回合
}

const (
	// PermissionRead 是 P0 默认权限档（工具白名单在执行入口再复查）。
	PermissionRead = "read"
	// PermissionEdit 允许改工作区内文本，需 --yes。
	PermissionEdit = "edit"
	// PermissionAuto 在 edit 之上可跑命令，需 --yes，且 shell 另由 --allow-commands 决定。
	PermissionAuto = "auto"
	// PermissionFull 解除根边界，需 --yes + 环境变量 CADT_AGENT_ALLOW_FULL=1。
	PermissionFull     = "full"
	EnvAllowFull       = "CADT_AGENT_ALLOW_FULL"
	readTools          = "list_dir / read_file / search_text"
	DefaultTimeoutSecs = 120
	maxTimeoutSecs     = 86400
	outputText         = "text"
	outputJSON         = "json"
)

// PermissionScopes 是 CLI 认得的档位（与前端 AI_SCOPES 同源取值，别在这里加新档位）。
var PermissionScopes = []string{PermissionRead, PermissionEdit, PermissionAuto, PermissionFull}

// ToolAllowlist 返回该档位下无头运行开放的只读/写入/命令工具。
//
// 与 GUI 的 toolsForScope 不是一张表：无头形态没有可点的审批界面，所以工具面按「能不能
// 无人值守地安全执行」裁剪，而不是按档位下发全集。
func ToolAllowlist(scope string, allowCommand bool) []string {
	tools := []string{"list_dir", "read_file", "search_text"}
	if scope == PermissionAuto || scope == PermissionFull {
		tools = append(tools, "write_file", "edit_file")
		if allowCommand {
			tools = append(tools, "run_command")
		}
	}
	return tools
}

// RootBounded 报告该档位是否要求「一切路径落在 --cwd 之内」。
// full 档的语义就是解除根边界（含工作区外写），因此必须另外用环境变量显式打开。
func RootBounded(scope string) bool {
	return scope != PermissionFull
}

// NeedsYes 报告该档位是否必须先给 --yes（read 档只读，不需要）。
func NeedsYes(scope string) bool {
	return scope != PermissionRead
}

// HeadlessUnsupported 判定「这个档位在无头形态讲不通」。
//
// edit 档的定义就是每一次写入都弹审批卡（`ai-permissions.ts` 的 write 分支：scope=edit 直接
// 返回 ask；免卡通道只有审批卡记住的**精确路径**与项目 allow 规则）。无头进程没有人点卡，
// 表现是干等到超时——所以 edit 不是「更严一档的选项」，而是不可用的选项。要写就用 auto：
// 它对工作区内非风险写直接放行（同文件 :304-308），根边界与工具白名单由无头侧兜住。
func HeadlessUnsupported(scope string) bool {
	return scope == PermissionEdit
}

// ReadTools 是给人类看的只读工具清单文案（--help 与参数错误提示共用，防两处漂移）。
func ReadTools() string { return readTools }

// AgentToolAllowlist 返回无头运行首版的工具白名单。给副本而不是包级切片：包级可变状态受
// TestRootGlobalBudget 记账，而白名单属 CLI 契约数据，就该和契约放在一起。
func AgentToolAllowlist() []string {
	return []string{"list_dir", "read_file", "search_text"}
}

// Timeout 把秒数换算成墙钟期限。
func (o *Options) Timeout() time.Duration {
	return time.Duration(o.TimeoutSecs) * time.Second
}

// JSONOutput 报告是否要求 JSON 终态对象。
func (o *Options) JSONOutput() bool {
	return o.OutputFormat == outputJSON
}

// runIDPattern 是运行标识的合法形状：只做文件名安全（无分隔符、无 ..、纯小写十六进制）。
var runIDPattern = regexp.MustCompile(`^[0-9a-f]{12}$`)

// ErrBadRunID 是「运行标识不合法」的哨兵。它与 ErrInvalidArgs 刻意分开：取号失败是
// 宿主内部问题（退出码 3），不是用户参数写错（退出码 2）。
var ErrBadRunID = errors.New("运行标识不合法")

// NewRunID 生成本次运行的标识，同时用于私有临时目录名与握手校验。
// 随机源异常时退到时间戳低 48 位，保证仍然满足文件名字符集且不抛错。
func NewRunID() string {
	var buf [6]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("%012x", time.Now().UnixNano()&0xffffffffffff)
	}
	return hex.EncodeToString(buf[:])
}

// ValidRunID 报告取值是否可安全用作目录名。
func ValidRunID(id string) bool {
	return runIDPattern.MatchString(id)
}

// ValidTempDirName 报告目录名是否是本工具的私有运行目录（清扫只认这个形状，
// 别的一律不碰——回收逻辑跑在用户数据目录里，误删的代价不可接受）。
func ValidTempDirName(name string) bool {
	return strings.HasPrefix(name, tempDirPrefix) && ValidRunID(strings.TrimPrefix(name, tempDirPrefix))
}

const tempDirPrefix = "cadt-agent-"

// TempDirName 返回本次运行的私有临时目录名（WebView2 用户数据目录与清理判据都用它）。
func TempDirName(runID string) (string, error) {
	if !ValidRunID(runID) {
		return "", fmt.Errorf("%w：%q", ErrBadRunID, runID)
	}
	return tempDirPrefix + runID, nil
}
