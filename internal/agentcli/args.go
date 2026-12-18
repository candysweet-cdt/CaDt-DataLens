// args.go：agent 子命令的识别与参数契约校验（纯函数 + 注入的路径/环境钩子）。
package agentcli

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"
)

// ErrInvalidArgs 是参数契约失败的哨兵：根壳据此选 invalid_args 终态（退出码 2），
// 不必按错误文案猜类型。
var ErrInvalidArgs = errors.New("参数契约失败")

// ErrConfirmRequired 是「档位需要显式确认」的哨兵：映射到退出码 4（方案 §4.3 预留位）。
var ErrConfirmRequired = errors.New("需要显式确认")

// Deps 注入路径与环境语义，让「目录无效」「full 档未开」这类判定可被表驱动测试覆盖，
// 不碰真盘也不依赖测试环境的环境变量。
type Deps struct {
	Getwd     func() (string, error)
	Abs       func(string) (string, error)
	Stat      func(string) (fs.FileInfo, error)
	LookupEnv func(string) (string, bool)
}

// DefaultDeps 用标准库补齐钩子（缺项也在这里补，不在调用点兜 nil）。
func DefaultDeps() Deps {
	return Deps{Getwd: os.Getwd, Abs: filepath.Abs, Stat: os.Stat, LookupEnv: os.LookupEnv}
}

// IsAgentMode 报告本进程是否以 agent 子命令启动（只看第一个实参，不做前缀匹配）。
func IsAgentMode(args []string) bool {
	return len(args) > 0 && strings.TrimSpace(args[0]) == "agent"
}

// ParseArgs 解析 agent 子命令参数；isAgent=false 表示其它启动形态。
func ParseArgs(args []string, deps Deps) (*Options, bool, error) {
	if !IsAgentMode(args) {
		return nil, false, nil
	}
	// 逐项补齐而不是整体替换：调用方只覆盖一个钩子时（测试常见），已给出的替身不能被悄悄丢掉。
	defaulted := DefaultDeps()
	if deps.Getwd == nil {
		deps.Getwd = defaulted.Getwd
	}
	if deps.Abs == nil {
		deps.Abs = defaulted.Abs
	}
	if deps.Stat == nil {
		deps.Stat = defaulted.Stat
	}
	if deps.LookupEnv == nil {
		deps.LookupEnv = defaulted.LookupEnv
	}
	opts := &Options{
		Permission:   PermissionRead,
		TimeoutSecs:  DefaultTimeoutSecs,
		OutputFormat: outputText,
	}
	jsonSet, formatSet := false, false
	setFormat := func(format string) error {
		if err := validFormat(format); err != nil {
			return err
		}
		if jsonSet && format != outputJSON {
			return invalid("--json 与 --output-format 冲突")
		}
		opts.OutputFormat = format
		formatSet = true
		return nil
	}
	applyText := func(name, value string) error {
		if strings.TrimSpace(value) == "" {
			return invalid(name + " 取值不能为空")
		}
		switch name {
		case "--cwd":
			opts.Cwd = strings.TrimSpace(value)
		case "--profile":
			opts.Profile = strings.TrimSpace(value)
		case "--model":
			opts.Model = strings.TrimSpace(value)
		case "--resume":
			// 只做形状预检，不复制会话 id 的完整规则（权威判定在 sessionstore.ValidSessionID，
			// 命中与否由消费端报 not_found）：这个值要拼进无头请求载荷，不能带路径分隔符。
			opts.Resume = strings.TrimSpace(value)
			if strings.ContainsAny(opts.Resume, `/\`) {
				return invalid("--resume 取值是会话 id 或 latest，不能带路径分隔符")
			}
		}
		return nil
	}

	seen := map[string]bool{}
	var prompt string
	promptGiven := false
	for i := 1; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			remaining := args[i+1:]
			if len(remaining) > 1 || (len(remaining) == 1 && promptGiven) {
				return nil, true, invalid("位置参数只能有一个，请用引号包起整条 prompt")
			}
			if len(remaining) == 1 {
				prompt, promptGiven = remaining[0], true
			}
			break
		}
		name, value, hasValue := strings.Cut(arg, "=")
		if strings.HasPrefix(name, "--") {
			if seen[name] {
				return nil, true, invalid("重复参数：" + name)
			}
			seen[name] = true
		}
		switch {
		case arg == "--stdin":
			if opts.UseStdin {
				return nil, true, invalid("--stdin 重复给出")
			}
			opts.UseStdin = true
		case arg == "--json":
			if formatSet && opts.OutputFormat != outputJSON {
				return nil, true, invalid("--json 与 --output-format 冲突")
			}
			jsonSet = true
			opts.OutputFormat = outputJSON
		case arg == "--yes", arg == "-y":
			opts.Yes = true
		case arg == "--allow-commands":
			opts.AllowCommand = true
		case arg == "--list-models":
			opts.ListModels = true
		case arg == "--show-config":
			opts.ShowConfig = true
		case arg == "--fork-session":
			opts.Fork = true
		case name == "--cwd" || name == "--profile" || name == "--model" || name == "--resume" ||
			name == "--timeout" || name == "--permission-mode" || name == "--output-format":
			if !hasValue {
				if i+1 >= len(args) || strings.HasPrefix(args[i+1], "-") {
					return nil, true, invalid(name + " 缺少取值")
				}
				i++
				value = args[i]
			}
			var err error
			switch name {
			case "--timeout":
				err = applyTimeout(opts, value)
			case "--permission-mode":
				err = applyPermission(opts, value)
			case "--output-format":
				err = setFormat(strings.ToLower(strings.TrimSpace(value)))
			default:
				err = applyText(name, value)
			}
			if err != nil {
				return nil, true, err
			}
		case strings.HasPrefix(arg, "-"):
			return nil, true, invalid("未知参数：" + arg)
		default:
			if promptGiven {
				return nil, true, invalid("位置参数只能有一个，请用引号包起整条 prompt")
			}
			prompt, promptGiven = arg, true
		}
	}

	if opts.ListModels && opts.ShowConfig {
		return nil, true, invalid("--list-models 和 --show-config 不能同时使用")
	}
	if (opts.ListModels || opts.ShowConfig) && (promptGiven || opts.UseStdin) {
		return nil, true, invalid("配置查询不能同时给出 prompt 或 --stdin")
	}
	if err := validateResume(opts); err != nil {
		return nil, true, err
	}
	// 列模型与配置诊断都是「问一句就走」的形态：不需要 prompt，也不建窗口。
	if !opts.ListModels && !opts.ShowConfig {
		switch {
		case opts.UseStdin && promptGiven:
			return nil, true, invalid("prompt 与 --stdin 只能二选一")
		case !opts.UseStdin && !promptGiven:
			return nil, true, invalid("缺少 prompt：给一个位置参数，或用 --stdin 从标准输入读取")
		case promptGiven:
			var err error
			opts.Prompt, err = normalizePrompt(prompt)
			if err != nil {
				return nil, true, err
			}
		}
	}
	if opts.Model != "" && opts.Profile != "" && strings.Contains(opts.Model, "|") {
		return nil, true, invalid("--model 已是「账号|模型」完整引用时，不要再给 --profile")
	}
	// 配置诊断不跑回合、不起进程，档位确认要求对它没有意义（它默认就是只读档）。
	if !opts.ShowConfig {
		if err := validateLadder(opts, deps); err != nil {
			return nil, true, err
		}
	}
	// 缺省也要解析：执行复查的工作区根必须是绝对路径，留空等于没有根边界。
	// 列模型不建窗口也不跑回合，没有根可言，跳过。
	if !opts.ListModels {
		if err := resolveCwd(opts, deps); err != nil {
			return nil, true, err
		}
	}
	return opts, true, nil
}

// ResumeLatest 是 --resume 的特殊取值：本工作区最近更新的会话。
const ResumeLatest = "latest"

// validateResume 检查续跑参数的自洽性。两条都是「脚本会误以为没事」的形态，所以按参数错误处理：
//  1. --fork-session 没有 --resume 就没有分叉源——否则会悄悄变成一次全新运行，而调用方以为续跑了旧对话；
//  2. --resume 与 --list-models / --show-config 互斥（后两者不跑回合，给了 resume 只会被忽略）。
//
// `--resume ""` 在 applyText 就被拦下（取值不能为空），不重复判。
func validateResume(opts *Options) error {
	if opts.Fork && opts.Resume == "" {
		return invalid("--fork-session 需要和 --resume <id|latest> 一起给：没有源会话就无从分叉")
	}
	if opts.Resume != "" && (opts.ListModels || opts.ShowConfig) {
		return invalid("--resume 与 --list-models / --show-config 不能同时给：后两者不跑回合")
	}
	if opts.Resume != "" && (opts.Model != "" || opts.Profile != "") {
		return invalid("--resume（含 --fork-session）沿用目标会话的模型，不能同时指定 --model 或 --profile")
	}
	if strings.EqualFold(opts.Resume, ResumeLatest) {
		opts.Resume = ResumeLatest
	}
	return nil
}

// validateLadder 检查档位的确认要求：无头形态没有审批界面，越往下越要显式说话。
func validateLadder(opts *Options, deps Deps) error {
	if !knownScope(opts.Permission) {
		return invalid("权限档仅支持 " + strings.Join(PermissionScopes, " / ") + "（收到 " + opts.Permission + "）")
	}
	if opts.Permission == PermissionFull {
		if v, ok := deps.LookupEnv(EnvAllowFull); !ok || v != "1" {
			return confirm(fmt.Sprintf("%s 档会解除工作区根边界且不进审批，须显式设 %s=1 才允许",
				PermissionFull, EnvAllowFull))
		}
	}
	if HeadlessUnsupported(opts.Permission) {
		return invalid(PermissionEdit + " 档在无头形态不可用：它每次写入都要审批卡，没人点就会一直等到超时。" +
			"要写文件请用 --permission-mode auto --yes（工作区内非风险写直接放行）。")
	}
	if NeedsYes(opts.Permission) && !opts.Yes {
		return confirm(fmt.Sprintf("%s 档会写文件或跑命令，无头运行没有审批界面，请加 --yes 显式确认",
			opts.Permission))
	}
	return nil
}

func knownScope(value string) bool {
	for _, scope := range PermissionScopes {
		if scope == value {
			return true
		}
	}
	return false
}

func applyTimeout(opts *Options, value string) error {
	secs, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil {
		return invalid("--timeout 需是整数秒：" + value)
	}
	if secs <= 0 || secs > maxTimeoutSecs {
		return invalid(fmt.Sprintf("--timeout 需在 1..%d 秒之间（收到 %d）", maxTimeoutSecs, secs))
	}
	opts.TimeoutSecs = secs
	return nil
}

func applyPermission(opts *Options, value string) error {
	opts.Permission = strings.ToLower(strings.TrimSpace(value))
	return nil
}

func validFormat(format string) error {
	if format != outputText && format != outputJSON {
		return invalid("--output-format 仅支持 text / json")
	}
	return nil
}

// resolveCwd 把工作区根收敛成绝对路径，并拒绝不存在与非目录。
func resolveCwd(opts *Options, deps Deps) error {
	value := opts.Cwd
	if value == "" {
		wd, err := deps.Getwd()
		if err != nil {
			return invalid("无法确定当前目录：" + err.Error())
		}
		value = wd
	}
	abs, err := deps.Abs(value)
	if err != nil {
		return invalid("--cwd 解析失败：" + err.Error())
	}
	info, err := deps.Stat(abs)
	if errors.Is(err, os.ErrNotExist) {
		return invalid("--cwd 指向的目录不存在：" + abs)
	}
	if err != nil {
		return invalid("--cwd 校验失败：" + err.Error())
	}
	if !info.IsDir() {
		return invalid("--cwd 不是目录：" + abs)
	}
	opts.Cwd = abs
	return nil
}

// ValidatePrompt 校验标准输入读到的正文（根壳读完后调用）。
func ValidatePrompt(text string) error {
	_, err := normalizePrompt(text)
	return err
}

const maxPromptBytes = 1 << 20

func normalizePrompt(text string) (string, error) {
	if len(text) > maxPromptBytes {
		return "", invalid("prompt 超过 1 MiB 上限")
	}
	if !utf8.ValidString(text) {
		return "", invalid("prompt 必须是 UTF-8 文本，不接受 UTF-16 或本地代码页")
	}
	text = strings.TrimPrefix(text, "\uFEFF")
	if strings.ContainsRune(text, 0) {
		return "", invalid("prompt 含 NUL，请用 UTF-8 文本")
	}
	if strings.TrimSpace(text) == "" {
		return "", invalid("prompt 为空")
	}
	return text, nil
}

// WantsJSON 在参数解析**失败**时判断调用方是否表达了 JSON 意图——解析失败时拿不到
// Options，但协议要求「能识别 JSON 输出意图的参数错误也适用本协议」（方案 §4.2）。
func WantsJSON(args []string) bool {
	for i, arg := range args {
		if arg == "--" {
			break
		}
		if arg == "--json" {
			return true
		}
		if arg == "--output-format" && i+1 < len(args) &&
			strings.EqualFold(strings.TrimSpace(args[i+1]), outputJSON) {
			return true
		}
		if name, value, hasValue := strings.Cut(arg, "="); hasValue &&
			name == "--output-format" && strings.EqualFold(strings.TrimSpace(value), outputJSON) {
			return true
		}
	}
	return false
}

// InvalidArgs 报告错误是否属于参数契约失败。
func InvalidArgs(err error) bool {
	return errors.Is(err, ErrInvalidArgs)
}

// NeedsConfirmation 报告错误是否是「缺显式确认」——它单独占退出码 4，
// 脚本要能区分「参数写错」与「档位没确认」。
func NeedsConfirmation(err error) bool {
	return errors.Is(err, ErrConfirmRequired)
}

// invalidError 带 Usage 文本（用户看得见正确用法），同时可被 errors.Is 判型。
type invalidError struct {
	reason  string
	sentine error
	verb    string
}

func (e *invalidError) Error() string { return e.verb + "：" + e.reason + "\n" + Usage }
func (e *invalidError) Unwrap() error { return e.sentine }

func invalid(reason string) error {
	return &invalidError{reason: reason, sentine: ErrInvalidArgs, verb: "参数错误"}
}

func confirm(reason string) error {
	return &invalidError{reason: reason, sentine: ErrConfirmRequired, verb: "需要确认"}
}
