package agentcli

// service.go：`datalens agent` 的隐藏宿主服务——独立隐藏实例、私有 WebView2 目录、任务下发与
// 终态回收。参数契约 / 退出码 / 协议编码 / 终态仲裁在 args.go · agentcli.go · result.go · arbitrate.go；
// 本文件只把它们编排成「一次运行」，并经 *App 匿名嵌入暴露两个绑定。
//
// 形态照抄 --convert：本进程不注册单实例、不参与转发，窗口建出来就保持隐藏（windowReady 早退），
// 前端 bridge-cli-agent 领任务跑一轮，结果经 FinishAgentRun 回到这里，由本服务统一写 stdout 并决定退出码。
//
// **绑定面纪律**：Service 上只有 `GetAgentRequest` / `FinishAgentRun` 两个导出方法（它们会成为
// main.App 的可调绑定）。其余动作是包级函数（Begin / SettleLocal / Cleanup / ExitCode / Active）——
// 包级函数不进绑定面，根壳据此驱动生命周期而不必新增 App 方法（历史事故：Scheduler.Start）。

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"datalens/internal/aiconfig"
	"datalens/internal/configdiag"
)

// agentRequest 是下发给前端的一次无头任务。prompt 只在本进程内交接，不进日志。
type agentRequest struct {
	Version       int      `json:"version"`
	RunID         string   `json:"run_id"`
	Prompt        string   `json:"prompt"`
	Cwd           string   `json:"cwd"`
	Permission    string   `json:"permission"`
	Profile       string   `json:"profile,omitempty"`
	Model         string   `json:"model,omitempty"`
	RootBounded   bool     `json:"root_bounded"`
	TimeoutSecs   int      `json:"timeout_secs"`
	ToolAllowlist []string `json:"tool_allowlist"`
	// Resume 是 --resume 的原样取值（会话 id 或 "latest"）；空 = 全新运行。
	// 会话归属与命中判定在前端（面板才知道本工作区的会话列表与租约），Go 只做透传与形状预检。
	Resume string `json:"resume,omitempty"`
	// Fork 是 --fork-session：先把 Resume 命中的会话分叉出来再跑，源会话不动。
	Fork bool `json:"fork,omitempty"`
}

// agentReport 是前端回报的终态载荷。
type agentReport struct {
	RunID     string `json:"run_id"`
	Status    string `json:"status"`
	Answer    string `json:"answer"`
	Message   string `json:"message"`
	ModelRef  string `json:"model_ref"`
	ElapsedMS int64  `json:"elapsed_ms"`
}

// ServiceDeps 是宿主注入的平台能力（Wails / 控制台 / 退出都不进引擎自己拿）。
type ServiceDeps struct {
	Logf func(level, format string, args ...any)
	// AppDataRoot 返回应用数据根（cli-runs 私有目录建在它下面）。
	AppDataRoot func() string
	// Version 是应用版本（配置诊断的信封里要回显）。
	Version string
	// ConfigSources 提供 --show-config 的配置落点与元数据读取能力。
	ConfigSources ConfigSources
	// AttachConsole 让 GUI 子系统的进程接上父控制台（--help / 只读查询都要）。
	AttachConsole func()
	// StdoutUsable 判断 stdout 是否为可用句柄（GUI 子系统下有时是坏的，退回 stderr）。
	StdoutUsable func() bool
	// Quit 走正常收口（关窗，释放 WebView2 子进程）。
	Quit func()
	// HardExit 先 Quit 再在 after 后硬退出；消息循环尚未起来时直接退出。
	HardExit func(after time.Duration, code int)
	Now      func() time.Time
}

// Service 是一次无头运行的载体。零值不可用；用 NewService 构造。
type Service struct {
	deps            ServiceDeps
	opts            *Options
	runID           string
	arb             *Arbiter
	tempRoot        string
	started         time.Time
	terminalWritten chan struct{}
	exitCode        atomic.Int32
	// 单一赢家调用一次；测试可用合成写入器，不更换进程标准句柄。
	writeFinal func(Result) int
}

// NewService 构造服务；必需项缺失直接 panic（与其它引擎的 fail-fast 同口径）。
func NewService(deps ServiceDeps) *Service {
	if deps.AppDataRoot == nil || deps.AttachConsole == nil || deps.StdoutUsable == nil ||
		deps.Quit == nil || deps.HardExit == nil {
		panic("agentcli.NewService：缺 ServiceDeps（AppDataRoot / AttachConsole / StdoutUsable / Quit / HardExit）")
	}
	deps.ConfigSources.validate()
	if deps.Logf == nil {
		deps.Logf = func(string, string, ...any) {}
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	s := &Service{deps: deps}
	s.writeFinal = s.writeResult
	return s
}

// Active 报告本进程是否处于 agent 运行模式（根壳用它跳过 GUI 附加流程、保持窗口隐藏）。
func Active(s *Service) bool { return s != nil && s.opts != nil }

// ExitCode 返回已落定终态对应的退出码（未落定时为 0，调用方应先用 EnsureSettled）。
func ExitCode(s *Service) int {
	if s == nil {
		return 0
	}
	if s.arb == nil {
		return 0
	}
	if _, settled := s.arb.Settled(); !settled {
		return 0
	}
	// Run() 可能比赢家的管道写入先退出；给那一次写入有界时间。
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case <-s.terminalWritten:
		return int(s.exitCode.Load())
	case <-timer.C:
		return StatusInternalError.ExitCode()
	}
}

// Begin 是 agent 分支的入口：附着父控制台 → 取号 → 解析参数 → 建私有目录 →
// 武装墙钟期限 → 读 --stdin。任何一步失败都按协议写出终态后直接退出，
// 不留「静默无输出」的调用体验。
func Begin(s *Service, args []string) {
	s.deps.AttachConsole()
	jsonOut := WantsJSON(args)
	runID := NewRunID()
	arb, err := NewArbiter(runID)
	if err != nil {
		abort(s, runID, StatusInternalError, err.Error(), jsonOut)
	}
	opts, _, parseErr := ParseArgs(args, DefaultDeps())
	if parseErr != nil {
		status := StatusInvalidArgs
		if NeedsConfirmation(parseErr) {
			status = StatusConfirmationRequired
		}
		abort(s, runID, status, parseErr.Error(), jsonOut)
	}
	// 列模型与配置诊断都是「问一句就走」：不建私有目录、不起 WebView2、不建窗口，所以排在装配之前。
	if opts.ListModels {
		s.emitModelRefs(runID, jsonOut)
	}
	if opts.ShowConfig {
		s.showConfig(opts.Cwd, jsonOut)
	}
	s.opts, s.runID, s.arb = opts, runID, arb
	s.started = s.deps.Now()
	s.terminalWritten = make(chan struct{})
	s.armLifecycle()
	if opts.UseStdin {
		// 保留主线程读取，不另起可能因同步管道阻塞而无法回收的输入协程。
		// 此时尚未建运行目录或 WebView，期限/中断的宿主硬退出可解除 EOF 等待。
		prompt, err := readAgentInput(os.Stdin)
		if err != nil {
			s.abortLocal(StatusInvalidArgs, err.Error())
		}
		s.opts.Prompt = prompt
	}
	if _, done := s.arb.Settled(); done {
		os.Exit(ExitCode(s))
	}
	if err := s.setupRunDir(); err != nil {
		s.abortLocal(StatusInternalError, err.Error())
	}
	if _, done := s.arb.Settled(); done {
		s.cleanup()
		os.Exit(ExitCode(s))
	}
}

func readAgentInput(in io.Reader) (string, error) {
	raw, err := io.ReadAll(io.LimitReader(in, maxPromptBytes+1))
	if err != nil {
		return "", fmt.Errorf("读取标准输入失败：%w", err)
	}
	return normalizePrompt(string(raw))
}

// SettleLocal 由根壳在异常路径上落终态（启动失败、窗口意外关闭、收尾兜底）。
// 返回 false 表示已有终态（不覆盖既成事实）。
func SettleLocal(s *Service, status Status, message string) bool {
	if s == nil {
		return false
	}
	return s.settleLocal(status, message)
}

// EnsureSettled 兜住「消息循环正常返回却没有终态」（窗口意外关闭）：没有终态就补一个内部错误。
func EnsureSettled(s *Service, message string) {
	if s == nil || s.arb == nil {
		return
	}
	if _, done := s.arb.Settled(); !done {
		s.settleLocal(StatusInternalError, message)
	}
}

// Cleanup 删除本次运行的私有目录（根壳在退出路径上调用）。
func Cleanup(s *Service) {
	if s == nil {
		return
	}
	s.cleanup()
}

// setupRunDir 只创建本次运行目录。旧目录没有活性证据，不能凭年龄自动删除。
func (s *Service) setupRunDir() error {
	dirName, err := TempDirName(s.runID)
	if err != nil {
		return err
	}
	root := s.deps.AppDataRoot()
	if root == "" {
		return errors.New("应用数据目录不可用，无法建立私有运行目录")
	}
	parent := filepath.Join(root, "cli-runs")
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return err
	}
	tempRoot := filepath.Join(parent, dirName)
	// 不认领已存在的目录，防止错误地清理另一运行的 WebView 文件。
	if err := os.Mkdir(tempRoot, 0o700); err != nil {
		return err
	}
	s.tempRoot = tempRoot
	webviewRoot := filepath.Join(tempRoot, "webview")
	if err := os.Mkdir(webviewRoot, 0o700); err != nil {
		return err
	}
	return os.Setenv("CADT_WEBVIEW_DATA_DIR", webviewRoot)
}

// armLifecycle 统一超时与 Ctrl+C；一旦回合落定就撤订阅。
// 没赢到终态的路径既不重复输出，也不关闭宿主或覆盖退出码。
func (s *Service) armLifecycle() {
	deadline := s.opts.Timeout()
	timer := time.NewTimer(deadline)
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt)
	go func() {
		defer timer.Stop()
		defer signal.Stop(ch)
		select {
		case <-s.arb.Wait():
			return
		case <-ch:
			if s.settleLocal(StatusInterrupted, "收到中止信号，运行结束") {
				s.deps.HardExit(3*time.Second, ExitCode(s))
			}
		case <-timer.C:
			if s.settleLocal(StatusTimeout, fmt.Sprintf("达到 %d 秒运行期限", s.opts.TimeoutSecs)) {
				s.deps.HardExit(5*time.Second, ExitCode(s))
			}
		}
	}()
}

// GetAgentRequest 供前端领取本次任务；非 agent 模式或已落定终态时返回空串。
func (s *Service) GetAgentRequest() string {
	if s == nil || s.opts == nil || s.arb == nil {
		return ""
	}
	if _, done := s.arb.Settled(); done {
		return ""
	}
	data, err := json.Marshal(agentRequest{
		Version:       ProtocolVersion,
		RunID:         s.runID,
		Prompt:        s.opts.Prompt,
		Cwd:           s.opts.Cwd,
		Permission:    s.opts.Permission,
		Profile:       s.opts.Profile,
		Model:         s.opts.Model,
		Resume:        s.opts.Resume,
		Fork:          s.opts.Fork,
		RootBounded:   RootBounded(s.opts.Permission),
		TimeoutSecs:   s.opts.TimeoutSecs,
		ToolAllowlist: ToolAllowlist(s.opts.Permission, s.opts.AllowCommand),
	})
	if err != nil {
		return ""
	}
	return string(data)
}

// FinishAgentRun 收前端回报的终态。只有本次 run_id 且协议内的终态、且是第一条才被接受；
// 过期或重复回报返回错误，让前端知道「你说的不算」而不是静默丢弃。
func (s *Service) FinishAgentRun(payload string) error {
	if s == nil || s.opts == nil || s.arb == nil {
		return errors.New("当前不是 agent 运行模式")
	}
	var report agentReport
	if err := json.Unmarshal([]byte(payload), &report); err != nil {
		return fmt.Errorf("终态载荷无效：%w", err)
	}
	result, err := NewResult(report.RunID, Status(report.Status),
		time.Duration(report.ElapsedMS)*time.Millisecond)
	if err != nil {
		return err
	}
	if result.Status == StatusOK {
		result = result.WithAnswer(report.Answer)
	} else {
		result = result.WithMessage(report.Message)
	}
	if !s.publish(result.WithRunConfig(report.ModelRef, s.opts.Permission)) {
		return fmt.Errorf("终态已落定或来源不合法，本次回报被丢弃：%s", report.Status)
	}
	// 先关闭 Wails，再由根壳回收自己的 WebView 目录；不能一边运行一边删。
	go s.deps.Quit()
	return nil
}

func (s *Service) abortLocal(status Status, detail string) {
	s.settleLocal(status, firstLineOf(detail))
	s.cleanup()
	os.Exit(ExitCode(s))
}

func (s *Service) settleLocal(status Status, message string) bool {
	if s.arb == nil {
		return false
	}
	result, err := NewResult(s.runID, status, s.deps.Now().Sub(s.started))
	if err != nil {
		return false
	}
	return s.publish(result.WithMessage(message).WithRunConfig("", s.opts.Permission))
}

func (s *Service) publish(result Result) bool {
	if !s.arb.Submit(result) {
		return false
	}
	// 如果下游停止消费管道，退出不能永久被最后一条写入锁住。
	limit := time.AfterFunc(5*time.Second, func() {
		s.deps.HardExit(0, StatusInternalError.ExitCode())
	})
	defer limit.Stop()
	defer close(s.terminalWritten)
	s.exitCode.Store(int32(s.writeFinal(result)))
	return true
}

func (s *Service) writeResult(result Result) int {
	jsonOut := s.opts.JSONOutput()
	if jsonOut && !s.deps.StdoutUsable() {
		fmt.Fprintln(os.Stderr, "无法写入 JSON：标准输出不可用")
		return StatusInternalError.ExitCode()
	}
	return writeAgentResult(s.outWriter(), os.Stderr, result, jsonOut)
}

func writeAgentResult(stdout, stderr io.Writer, result Result, jsonOut bool) int {
	if err := Write(stdout, result, jsonOut); err != nil {
		fmt.Fprintf(stderr, "终端协议写出失败：%v\n", err)
		return StatusInternalError.ExitCode()
	}
	if result.Status != StatusOK {
		message := result.Message
		if message == "" {
			message = "agent 运行未成功"
		}
		fmt.Fprintf(stderr, "%s：%s\n", result.Status, message)
	}
	return result.ExitCode
}

// outWriter 选一个真正能写的输出：GUI 子系统下 stdout 有时是坏句柄，
// 这时退回 stderr 保证调用方不至于什么都收不到（与 patchWriter 同一判据）。
func (s *Service) outWriter() io.Writer {
	if s.deps.StdoutUsable() {
		return os.Stdout
	}
	return os.Stderr
}

// cleanup 删除本次运行的私有目录。删不掉不算失败（Windows 上 WebView2 句柄可能还没释放干净），
// 但必须留一行 stderr 说明——否则用户不知道磁盘上堆了什么。
func (s *Service) cleanup() {
	if s.tempRoot == "" {
		return
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		err := os.RemoveAll(s.tempRoot)
		if err == nil || !time.Now().Before(deadline) {
			if err != nil {
				fmt.Fprintf(os.Stderr, "私有运行目录未清理干净（可手工删除）：%s\n", s.tempRoot)
			}
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// emitModelRefs 打印可用模型引用后直接退出。文本模式一行一个 ref（可直接喂给
// --model），JSON 模式一个对象。只输出 id 与名称，凭据字段不参与序列化。
func (s *Service) emitModelRefs(runID string, jsonOut bool) {
	refs, err := aiconfig.ListModelRefs()
	if err != nil {
		detail := "读取模型列表失败：" + err.Error()
		if errors.Is(err, aiconfig.ErrNoProfiles) {
			detail = "尚未配置可用的 AI 账号，请先在设置中添加模型账号"
		}
		abort(s, runID, StatusConfigError, detail, jsonOut)
		return
	}
	if !jsonOut {
		for _, ref := range refs {
			if _, err := fmt.Fprintln(s.outWriter(), ref.Ref); err != nil {
				fmt.Fprintf(os.Stderr, "模型列表写出失败：%v\n", err)
				os.Exit(StatusInternalError.ExitCode())
			}
		}
		os.Exit(0)
	}
	data, mErr := json.Marshal(map[string]any{
		"version": ProtocolVersion, "type": "models", "models": refs,
	})
	if mErr != nil {
		fmt.Fprintf(os.Stderr, "模型列表序列化失败：%v\n", mErr)
		os.Exit(StatusInternalError.ExitCode())
	}
	if !s.deps.StdoutUsable() {
		fmt.Fprintln(os.Stderr, "无法写入模型列表 JSON：标准输出不可用")
		os.Exit(StatusInternalError.ExitCode())
	}
	if _, wErr := os.Stdout.Write(append(data, '\n')); wErr != nil {
		fmt.Fprintf(os.Stderr, "模型列表写出失败：%v\n", wErr)
		os.Exit(StatusInternalError.ExitCode())
	}
	os.Exit(0)
}

// showConfig 打印配置来源诊断后直接退出（与 --list-models 同一条「问一句就走」的路径）。
// 信封本身在 internal/configdiag；这里只负责写出去。
func (s *Service) showConfig(cwd string, jsonOut bool) {
	report := collectConfig(s.deps.ConfigSources, configOptions{
		AppDataRoot: s.deps.AppDataRoot(),
		Workspace:   cwd,
		AppVersion:  s.deps.Version,
		Now:         s.deps.Now,
	})
	if !jsonOut {
		if _, err := fmt.Fprintln(s.outWriter(), configdiag.Text(report)); err != nil {
			fmt.Fprintf(os.Stderr, "配置诊断写出失败：%v\n", err)
			os.Exit(StatusInternalError.ExitCode())
		}
		os.Exit(0)
	}
	data, err := json.Marshal(report)
	if err != nil {
		fmt.Fprintf(os.Stderr, "配置诊断序列化失败：%v\n", err)
		os.Exit(StatusConfigError.ExitCode())
	}
	if !s.deps.StdoutUsable() {
		fmt.Fprintln(os.Stderr, "无法写入配置诊断 JSON：标准输出不可用")
		os.Exit(StatusInternalError.ExitCode())
	}
	if _, wErr := os.Stdout.Write(append(data, '\n')); wErr != nil {
		fmt.Fprintf(os.Stderr, "配置诊断写出失败：%v\n", wErr)
		os.Exit(StatusConfigError.ExitCode())
	}
	os.Exit(0)
}

// abort 用于尚未建立服务状态的失败（取号 / 解析）：写终态、报诊断、退出。
func abort(s *Service, runID string, status Status, detail string, jsonOut bool) {
	// 完整文本（含 Usage）只给 stderr：协议对象里的 message 是终态原因，不能把帮助文本
	// 折成一行糊进 message 里把真正的原因挤掉（实测 --cwd 无效时原因被 Usage 淹没）。
	fmt.Fprintln(os.Stderr, detail)
	result, err := NewResult(runID, status, 0)
	if err != nil {
		os.Exit(status.ExitCode())
	}
	if jsonOut && !s.deps.StdoutUsable() {
		fmt.Fprintln(os.Stderr, "无法写入 JSON：标准输出不可用")
		os.Exit(StatusInternalError.ExitCode())
	}
	if writeErr := Write(s.outWriter(), result.WithMessage(firstLineOf(detail)), jsonOut); writeErr != nil {
		fmt.Fprintf(os.Stderr, "终端协议写出失败：%v\n", writeErr)
		os.Exit(StatusInternalError.ExitCode())
	}
	os.Exit(status.ExitCode())
}

// firstLineOf 取诊断首行（Usage 多行文本进 JSON 会糊成一条长串）。
func firstLineOf(text string) string {
	if idx := strings.IndexAny(text, "\r\n"); idx >= 0 {
		return text[:idx]
	}
	return text
}
