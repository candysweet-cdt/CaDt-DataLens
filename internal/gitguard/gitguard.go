// Package gitguard：在 AI 起进程之前跑一遍仓库自带的 Git 守卫脚本。
//
// 规则真源是 `tools/hooks/git-guard.mjs`（随版本内嵌，运行时释放在应用数据目录）：
// 同一个脚本已经挂在 WorkBuddy / Claude Code / Cursor / ZCode 四个 harness 上，
// 本应用自己的 agent 也走它，规则就只有一处可改。判定口径（退出码 0 只表示「本检查通过」、
// 2 拒绝命令、其余为守卫自身故障）与 stdin 负载形状沿用脚本现状，这里不复述规则内容。
//
// 启用面是**本机配置**（config.json 的 `gitGuard.roots`），并且**刻意没有前端写通道**：
// 若开关能被页面 JS / 插件 / 模型拨动，这道闸就等同于没有。
//
// 分层：本包是 L1 引擎，不 import main、不碰 Wails；起进程动作经 `Deps.Spawn` 注入，
// 默认实现在 spawn.go，测试用替身断言「拦截时进程一次都没起」。
package gitguard

import (
	"encoding/json"
	"errors"
	"io/fs"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/runtimehint"
)

// 内嵌的守卫脚本（根目录 embed_assets.go 注入；与 skills.Embedded 同一套写法）。
// 声明成 fs.FS 而不是 embed.FS：根侧传什么都是只读资源，本包不需要 embed 的具体类型。
var Embedded fs.FS

// EmbeddedPath 是脚本在内嵌 FS 里的路径（仓库根的相对路径，保持与源文件同名便于追溯）。
const EmbeddedPath = "tools/hooks/git-guard.mjs"

// 目录名与文件名：释放在 <appdata>/guards/git-guard.mjs。放应用数据目录而不是 exe 旁，
// 是因为安装目录可能在 Program Files（只读），而便携目录可能被同步盘复制走。
const (
	releaseDirName  = "guards"
	scriptFileName  = "git-guard.mjs"
	defaultTimeout  = 3000
	minTimeoutMS    = 300
	maxTimeoutMS    = 15000
	maxDiagRunes    = 200
	defaultNodeName = "node"
)

// Action 是检查结论的四种走向。
const (
	ActionSkipped     = "skipped"     // 未命中已启用的根：没有检查，也没有起进程
	ActionAllow       = "allow"       // 守卫放行（退出码 0）
	ActionBlocked     = "blocked"     // 守卫拦截（退出码 2）
	ActionUnavailable = "unavailable" // 守卫自己没跑成：启用状态下按拒绝处理
)

// Category 是固定的诊断类别（前端与日志按它分类，不拼原始 stderr）。
const (
	CategoryNone         = ""
	CategoryBlocked      = "blocked"
	CategoryNodeMissing  = "node_missing"
	CategoryScriptFailed = "script_unavailable"
	CategoryTimeout      = "timeout"
	CategoryGuardError   = "guard_error"
)

// Config 是 `gitGuard` 的本机配置投影（真源在 appconfig，本包只认这三项）。
type Config struct {
	// NodeExe 是显式配置的 node 可执行文件绝对路径；空 = 按 PATH 找 node。
	NodeExe string
	// Roots 是已启用的仓库根（绝对路径；比对时折平分隔符与大小写）。
	Roots []string
	// TimeoutMs 是守卫子进程的时间预算；越界钳制，非正数回落默认值。
	TimeoutMs int
}

// Verdict 是一次检查的结果。字段全部可入日志与前端，唯独不含原始命令与原始 stderr。
type Verdict struct {
	Allowed   bool   `json:"allowed"`
	Action    string `json:"action"`
	Category  string `json:"category"`
	Message   string `json:"message"`
	Root      string `json:"root"`
	Node      string `json:"node"`
	Script    string `json:"script"`
	ElapsedMs int64  `json:"elapsedMs"`
}

// SpawnResult 是守卫子进程的产出。
type SpawnResult struct {
	Code     int
	TimedOut bool
	Stderr   string
	Err      error
}

// Deps 是构造依赖。Root / Config 必填（缺一个就静默失去保护能力，所以 fail-fast）。
type Deps struct {
	Logf   func(level, format string, args ...any)
	Root   func() string
	Config func() Config
	// LookPath / StatFile / ReadScript / WriteScript 是平台与 IO 接缝，默认走真实实现。
	LookPath    func(name string) (string, error)
	StatFile    func(path string) (bool, error)
	WriteScript func(path string, data []byte) error
	ReadScript  func(path string) ([]byte, error)
	// Spawn 起守卫进程；nil 时用 spawnNode（见 spawn.go）。
	Spawn func(nodeExe, script, payload string, timeoutMs int) SpawnResult
	// Now 便于测试注入。
	Now func() time.Time
}

// Service 是绑定承载体（根 App 匿名嵌入，导出方法即前端绑定面）。
type Service struct {
	deps Deps
}

// New 构造服务；Root / Config 缺失直接 panic——漏注入必须在启动期炸，
// 而不是运行时静默返回 skipped。
func New(deps Deps) *Service {
	if deps.Root == nil {
		panic("gitguard.New：缺 Deps.Root（应用数据目录不可用时守卫无法释放脚本）")
	}
	if deps.Config == nil {
		panic("gitguard.New：缺 Deps.Config（没有启用面就无法判断该不该检查）")
	}
	if deps.Logf == nil {
		deps.Logf = func(string, string, ...any) {}
	}
	if deps.LookPath == nil {
		deps.LookPath = defaultLookPath
	}
	if deps.StatFile == nil {
		deps.StatFile = defaultStatFile
	}
	if deps.WriteScript == nil {
		deps.WriteScript = defaultWriteScript
	}
	if deps.ReadScript == nil {
		deps.ReadScript = defaultReadScript
	}
	if deps.Spawn == nil {
		deps.Spawn = spawnNode
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps}
}

// 绑定入口的取值边界。
const (
	// MaxCommandBytes 命令文本上限。守卫是纯文本判定、负载走 stdin 不受 argv 长度限制，
	// 但超长命令（模型贴了整份脚本）截断后再判会漏掉后半段里的 git 命令，所以整条拒。
	MaxCommandBytes = 64 << 10
	// MaxToolNameRunes 工具名上限（只进负载与日志，越界按 rune 截）。
	MaxToolNameRunes = 60
)

// GitGuardCheck 是绑定入口（根 App 匿名嵌入 *Service 后前端 FQN = main.App.GitGuardCheck）。
//
// 与 Check 的差别只有入参收敛：绑定面接受任意字符串，必须限量后再进引擎。
// 返回 error 只表示「这次问不成」（入参非法 / 引擎没装配）。调用方必须按**拒绝执行**处理，
// 不能当成「没判出问题就是放行」——启用状态下的守卫是硬闸。
//
// cwd 是命令实际的工作目录，sessionRoot 是会话作用域根：两者任一命中已启用的根就要检查。
// 只按 cwd 判，模型把 cwd 指到仓库外的临时目录就能绕过启用面。
func (s *Service) GitGuardCheck(cwd, sessionRoot, toolName, command string) (*Verdict, error) {
	if s == nil {
		return nil, errors.New("Git 守卫未装配（应用内部状态异常），命令未执行")
	}
	if len(command) > MaxCommandBytes {
		return nil, errors.New("命令超过守卫可判定的长度上限（64 KB），命令未执行")
	}
	name := strings.TrimSpace(toolName)
	if runes := []rune(name); len(runes) > MaxToolNameRunes {
		// 按 rune 截：工具名可能含中文，劈开码位会带出乱码。
		name = string(runes[:MaxToolNameRunes])
	}
	return s.check(strings.TrimSpace(cwd), strings.TrimSpace(sessionRoot), name, command), nil
}

// ReleasePath 是守卫脚本的释放路径（只算路径，不写盘）。给配置诊断用：
// 「守卫为什么没生效」的第一现场就是这个文件在不在、和内嵌的那份是不是一致。
func ReleasePath(appDataRoot string) string {
	if strings.TrimSpace(appDataRoot) == "" {
		return ""
	}
	return filepath.Join(appDataRoot, releaseDirName, scriptFileName)
}

// EmbeddedScript 返回内嵌的守卫脚本内容（未内嵌时报错）。
func EmbeddedScript() ([]byte, error) {
	if Embedded == nil {
		return nil, &notFoundError{what: "本构建未内嵌守卫脚本"}
	}
	return fs.ReadFile(Embedded, EmbeddedPath)
}

// NormalizeConfig 归一化本机配置：去空去重、超时钳制。
// 只做形状归一，不做「这个根存不存在」的判断——目录可能是还没克隆下来的路径，
// 用户先登记后 clone 是正常顺序。
func NormalizeConfig(raw Config) Config {
	out := Config{NodeExe: strings.TrimSpace(raw.NodeExe), TimeoutMs: raw.TimeoutMs}
	if out.TimeoutMs <= 0 {
		out.TimeoutMs = defaultTimeout
	}
	if out.TimeoutMs < minTimeoutMS {
		out.TimeoutMs = minTimeoutMS
	}
	if out.TimeoutMs > maxTimeoutMS {
		out.TimeoutMs = maxTimeoutMS
	}
	seen := map[string]bool{}
	for _, item := range raw.Roots {
		root := trimSep(strings.TrimSpace(item))
		if root == "" {
			continue
		}
		key := foldPath(root)
		if seen[key] {
			continue
		}
		seen[key] = true
		out.Roots = append(out.Roots, root)
	}
	return out
}

// MatchRoot 返回覆盖 path 的最深已启用根（无命中返回空串）。
// 取最深而不是第一个：`D:\repo` 与 `D:\repo\sub` 同时登记时，子目录里那条命令
// 该按子仓库的启用状态判定，别让父目录的「未登记」把子目录的「已登记」吃掉。
func MatchRoot(roots []string, paths ...string) string {
	best := ""
	bestDepth := -1
	for _, raw := range paths {
		target := strings.TrimSpace(raw)
		if target == "" {
			continue
		}
		norm := trimSep(target)
		folded := foldPath(norm)
		for _, root := range roots {
			trimmed := trimSep(root)
			if trimmed == "" {
				continue
			}
			key := foldPath(trimmed)
			if folded != key && !strings.HasPrefix(folded, key+"/") {
				continue
			}
			depth := strings.Count(key, "/")
			if depth > bestDepth {
				best, bestDepth = trimmed, depth
			}
		}
	}
	return best
}

// check 是引擎入口（非导出：匿名嵌入 *App 后只有 GitGuardCheck 进绑定面，
// Service 上多一个导出方法就多一个前端可调动作）：命令即将在 cwd 起进程，问一次「能不能起」。
// 返回的 Verdict 永不为 nil——未启用也要让调用方拿到 skipped 这个明确结论。
func (s *Service) check(cwd, sessionRoot, toolName, command string) *Verdict {
	cfg := NormalizeConfig(s.deps.Config())
	paths := []string{cwd, sessionRoot}
	root := MatchRoot(cfg.Roots, paths...)
	if root == "" {
		return &Verdict{Allowed: true, Action: ActionSkipped, Category: CategoryNone}
	}
	if strings.TrimSpace(command) == "" {
		// 空命令在工具入口就被拒了；这里不额外判失败，免得把一个已有报错盖成守卫报错。
		return &Verdict{Allowed: true, Action: ActionSkipped, Category: CategoryNone, Root: root}
	}
	started := s.deps.Now()
	v := &Verdict{Root: root}
	node, err := s.resolveNode(cfg)
	if err != nil {
		return s.fail(v, CategoryNodeMissing, err.Error(), started)
	}
	v.Node = node
	script, err := s.scriptPath()
	if err != nil {
		return s.fail(v, CategoryScriptFailed, err.Error(), started)
	}
	v.Script = script
	payload, err := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       strings.TrimSpace(toolName),
		"tool_input":      map[string]any{"command": command},
	})
	if err != nil {
		return s.fail(v, CategoryGuardError, "守卫负载编码失败", started)
	}
	res := s.deps.Spawn(node, script, string(payload), cfg.TimeoutMs)
	return s.classify(v, res, started)
}

// classify 把子进程产出映射成固定结论。注意退出码 2 是「拦截」，
// 其余非零（含 Node 自身的语法/模块错误）是「守卫没跑成」——启用状态下两者都阻止原命令，
// 但类别不同，用户看到的修法也不同。
func (s *Service) classify(v *Verdict, res SpawnResult, started time.Time) *Verdict {
	v.ElapsedMs = s.deps.Now().Sub(started).Milliseconds()
	switch {
	case res.TimedOut:
		return s.fail(v, CategoryTimeout, "守卫脚本超时未返回（已终止）", started)
	case res.Err != nil:
		return s.fail(v, CategoryGuardError, "守卫进程未能启动："+cleanDiagnostic(res.Err.Error()), started)
	case res.Code == 0:
		v.Allowed = true
		v.Action = ActionAllow
		v.Message = "Git 守卫已放行（用时 " + itoa(int(v.ElapsedMs)) + " ms）"
		return v
	case res.Code == 2:
		v.Allowed = false
		v.Action = ActionBlocked
		v.Category = CategoryBlocked
		v.Message = "Git 守卫拦截（命中规则：" + blockedRuleLabel(res.Stderr) + "）：整文件回退类 git 命令不会执行，进程未启动。\n" +
			"替代：切分支用 `git switch`，撤销某处改动用编辑工具按 hunk 反向改，只看历史用 `git show HEAD:<路径>`，" +
			"暂收起全部改动用 `git stash -u`；只撤暂存的 `git restore --staged <路径>` 是允许的。\n" +
			"守卫说明：" + firstLine(res.Stderr)
		s.logf("info", "Git 守卫拦截（根：%s · 用时 %d ms）", v.Root, v.ElapsedMs)
		return v
	default:
		return s.fail(v, CategoryGuardError, "守卫脚本异常退出（退出码 "+itoa(res.Code)+"）："+firstLine(res.Stderr), started)
	}
}

// fail 统一「守卫不可用」出口：启用状态下即拒绝，并把原因写进结论与日志。
func (s *Service) fail(v *Verdict, category, reason string, started time.Time) *Verdict {
	v.Allowed = false
	v.Action = ActionUnavailable
	v.Category = category
	v.ElapsedMs = s.deps.Now().Sub(started).Milliseconds()
	v.Message = "Git 守卫不可用（" + category + "）：" + reason +
		"\n本次命令未启动。该仓库根已登记在 config.json 的 gitGuard.roots 里，守卫是硬闸：" +
		"装好 Node / 修复脚本后重试，或由用户自己把该根从 gitGuard.roots 移除（应用不提供这个写入口）。"
	s.logf("warn", "Git 守卫不可用（%s · 根：%s）：%s", category, v.Root, reason)
	return v
}

// resolveNode 定位 node：显式配置优先，其次 PATH。配置了但文件不存在要报错——
// 静默回落到 PATH 会让「以为在用 A，实际在用 B」变成排障黑洞。
func (s *Service) resolveNode(cfg Config) (string, error) {
	if explicit := cfg.NodeExe; explicit != "" {
		ok, err := s.deps.StatFile(explicit)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", &notFoundError{what: "配置的 Node 不存在：" + cleanDiagnostic(explicit)}
		}
		return explicit, nil
	}
	found, err := s.deps.LookPath(defaultNodeName)
	if err != nil {
		return "", &notFoundError{what: nodeMissingHint()}
	}
	if strings.TrimSpace(found) == "" {
		return "", &notFoundError{what: nodeMissingHint()}
	}
	return found, nil
}

// nodeMissingHint 统一「PATH 里没有 node」的措辞：装法走 runtimehint，
// 配置里的绝对路径逃生口只有本包知道，留在这一层补一句。
func nodeMissingHint() string {
	return runtimehint.Missing(defaultNodeName, "Git 守卫脚本由它执行") +
		"也可在 config.json 的 gitGuard.nodeExe 写绝对路径。"
}

// scriptPath 把内嵌脚本释放到 <appdata>/guards/git-guard.mjs 并返回路径。
// 每次都比对内容再决定写不写：脚本被清理、被改坏（含被 AI 自己的写工具改过）时自愈，
// 否则「守卫规则文件」就成了一个模型可以悄悄改成永远 exit 0 的东西。
func (s *Service) scriptPath() (string, error) {
	if Embedded == nil {
		return "", &notFoundError{what: "本构建未内嵌守卫脚本"}
	}
	want, err := fs.ReadFile(Embedded, EmbeddedPath)
	if err != nil {
		return "", &notFoundError{what: "读取内嵌守卫脚本失败：" + cleanDiagnostic(err.Error())}
	}
	root := strings.TrimSpace(s.deps.Root())
	if root == "" {
		return "", &notFoundError{what: "应用数据目录不可用，无法释放守卫脚本"}
	}
	path := ReleasePath(root)
	if cur, readErr := s.deps.ReadScript(path); readErr == nil && string(cur) == string(want) {
		return path, nil
	}
	if err := s.deps.WriteScript(path, want); err != nil {
		return "", &notFoundError{what: "写入守卫脚本失败：" + cleanDiagnostic(err.Error())}
	}
	s.logf("info", "已释放 Git 守卫脚本：%s（%d 字节）", path, len(want))
	return path, nil
}

type notFoundError struct{ what string }

func (e *notFoundError) Error() string { return e.what }

// firstLine 取外部文本的第一条非空行并清洗限长。守卫脚本的首行是固定标题文案；
// 它后面的「被拦的命令：…」会回显命令原文（可能含令牌与内联脚本），不能转进模型上下文。
func firstLine(text string) string {
	for _, line := range strings.Split(text, "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			return cleanDiagnostic(trimmed)
		}
	}
	return ""
}

// blockedRuleLabel 从守卫 stderr 里取「命中的是：」一项，只认脚本现有的三种取值；
// 认不出就回落通用说法，而不是把任意一行当规则名转发出去。
func blockedRuleLabel(stderr string) string {
	for _, line := range strings.Split(stderr, "\n") {
		trimmed := strings.TrimSpace(line)
		for _, prefix := range []string{"命中的是：", "命中的是:"} {
			if !strings.HasPrefix(trimmed, prefix) {
				continue
			}
			value := strings.TrimSpace(strings.TrimPrefix(trimmed, prefix))
			switch value {
			case "git checkout", "git restore":
				return value
			}
			return "整文件回退"
		}
	}
	return "整文件回退"
}

// cleanDiagnostic 把文本压成单行、剥 ANSI 转义与控制符并按 rune 限长（守卫文案是中文，
// 按字节截会劈开码位）。
func cleanDiagnostic(text string) string {
	if text == "" {
		return ""
	}
	var b strings.Builder
	count := 0
	space := false
	truncated := false
	runes := []rune(text)
	for i := 0; i < len(runes); i++ {
		if count >= maxDiagRunes {
			truncated = true
			break
		}
		ch := runes[i]
		if ch == 0x1b { // ANSI 转义序列：跳到终止字母字节
			for i++; i < len(runes) && !isASCIILetter(runes[i]); i++ {
			}
			continue
		}
		if ch <= 0x20 {
			space = b.Len() > 0
			continue
		}
		if space {
			b.WriteByte(' ')
			count++
			space = false
		}
		b.WriteRune(ch)
		count++
	}
	out := strings.TrimSpace(b.String())
	if truncated {
		out += "…" // 只有「确实还有内容」才加标记：rune 计数已含省略号之前的全部保留字符
	}
	return out
}

func isASCIILetter(r rune) bool {
	return (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z')
}

func foldPath(p string) string { return strings.ToLower(filepath.ToSlash(p)) }

func trimSep(p string) string {
	if len(p) <= 1 {
		return p
	}
	return strings.TrimRight(p, `/\`)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func (s *Service) logf(level, format string, args ...any) {
	s.deps.Logf(level, "gitguard："+format, args...)
}
