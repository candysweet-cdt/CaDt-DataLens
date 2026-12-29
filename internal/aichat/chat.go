package aichat

// AI 对话入口（Wails 绑定层）：发消息/停止/触摸看门狗/连通性测试/模型列举与目录工具。

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/aitransport"

	"datalens/internal/appdata"
)

// ===== Chat 结构与构造（Deps / Chat / New / logf） =====
// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Transport 是协议与 SSE 引擎（根壳构造一次，本包只调用）。
	Transport *aitransport.Transport
	// Emit 前端事件推送（根壳注入应用级广播）。
	Emit func(event string, payload any)
	// Logf 诊断日志（根壳注入 writeAppLog）。
	Logf func(level, format string, args ...any)
}

// Chat AI 对话引擎：流注册表、取消与看门狗在本包，协议在 internal/aitransport。
type Chat struct {
	deps Deps
}

// New 构造对话引擎。
func New(deps Deps) *Chat { return &Chat{deps: deps} }

func (c *Chat) logf(level, format string, args ...any) {
	if c.deps.Logf != nil {
		c.deps.Logf(level, format, args...)
	}
}

// ===== 聊天主链路（AISendChat / sendPredict / AIStop / AITouchStream） =====
// AISendChat 启动一轮流式对话。立即返回后由 goroutine 通过 ai-* 事件推送：
// ai-chunk / ai-think / ai-toolcall / ai-done / ai-error。同一 sessionId 的新请求
// 会先取消旧请求；AIStop 按 sessionId 前缀取消（前端传 session.id#round）。
func (c *Chat) AISendChat(sessionId string, cfg aitransport.Config, messages []aitransport.Message, tools []aitransport.ToolDef, retryMax int) error {
	sessionId = strings.TrimSpace(sessionId)
	if sessionId == "" {
		return errors.New("会话标识为空")
	}
	// 预测下一句：独立的一次发送（不重试、不排队、20 秒总期限），失败只静默收尾，
	// 绝不向主会话报错或写用量。走同一个绑定方法，不扩展 Wails 方法集。
	if cfg.PredictNext || strings.HasPrefix(sessionId, aitransport.PredictIDPrefix) {
		return c.sendPredict(sessionId, cfg, messages, tools)
	}
	if retryMax < 0 {
		retryMax = 0
	}
	if retryMax > 10 {
		retryMax = 10
	}
	if err := aitransport.ValidateConfig(cfg); err != nil {
		return err
	}
	if fixed := aitransport.SanitizeMessages(messages); fixed > 0 {
		// 兜底：前端已在工具轮把错误作为工具结果回给模型；这里防止旧会话/其他路径的坏参数整轮拒收。
		cfg.PredictSourceFragile = true // 实际发出的内容已被改写：来源不可用于预测
		c.logf("warn", "AI 请求包含 %d 个非法工具参数，已按 {} 兜底发送", fixed)
	}
	if err := aitransport.ValidateMessages(messages); err != nil {
		return err
	}
	if err := aitransport.ValidateTools(tools); err != nil {
		return err
	}

	ctx, cancel := context.WithCancelCause(context.Background())
	if strings.HasPrefix(sessionId, aitransport.AdvisorIDPrefix) {
		deadline, stopAdvisor := context.WithTimeoutCause(ctx, aitransport.AdvisorTimeout, errors.New("顾问咨询超时"))
		defer stopAdvisor()
		ctx = deadline
	}
	entry := &aiStreamEntry{ctx: ctx, cancel: cancel}

	aiStreams.Lock()
	if old := aiStreams.entries[sessionId]; old != nil {
		old.cancel(context.Canceled)
	}
	aiStreams.entries[sessionId] = entry
	aiStreams.Unlock()

	go func() {
		defer c.recoverStream(sessionId)
		defer func() {
			aiStreams.Lock()
			if aiStreams.entries[sessionId] == entry {
				delete(aiStreams.entries, sessionId)
			}
			aiStreams.Unlock()
			cancel(context.Canceled)
		}()

		started := time.Now()
		c.logf("info", "AI 请求：provider=%s host=%s model=%s messages=%d tools=%d",
			aitransport.ProviderName(cfg), aitransport.BaseHost(cfg.BaseURL), cfg.Model, len(messages), len(tools))
		// 传输层串行投递事件。取消可能恰好发生在最后一次读和 done 之间，
		// 或在 done 回调内，前者不能再放行工具轮，后者不重复发停止终帧。
		doneSent, toolStarted := false, false
		emit := func(event string, payload any) {
			if doneSent || errors.Is(context.Cause(ctx), errStreamPanic) {
				return
			}
			if ctx.Err() != nil && (event == aitransport.EventToolCall || event == aitransport.EventDone) {
				return
			}
			if !c.emit(sessionId, event, payload) {
				cancel(errStreamPanic)
				return
			}
			doneSent = event == aitransport.EventDone
			toolStarted = toolStarted || event == aitransport.EventToolCall
		}
		err := c.deps.Transport.StreamResponse(ctx, cancel, sessionId, cfg, messages, tools, emit, retryMax)
		cause := context.Cause(ctx)

		switch {
		case errors.Is(cause, errStreamPanic):
			c.emitPanickedStream(sessionId)
		case doneSent:
			c.logf("info", "AI 请求结束（%s）", time.Since(started).Round(time.Millisecond))
		case errors.Is(cause, aitransport.ErrIdleTimeout) && !errors.Is(err, aitransport.ErrStreamTruncated):
			// cause 是带实际秒数的 idleTimeoutError；用户看到的文案要说清具体阈值。
			c.emit(sessionId, aitransport.EventError, aitransport.NewErrorPayload(sessionId, cause))
			c.logf("error", "AI 流中断：%v", cause)
		case errors.Is(cause, context.DeadlineExceeded) && strings.HasPrefix(sessionId, aitransport.AdvisorIDPrefix):
			c.emit(sessionId, aitransport.EventError, aitransport.ErrorPayload{Id: sessionId, Message: "顾问咨询超时"})
		case errors.Is(cause, context.Canceled):
			if !c.emit(sessionId, aitransport.EventDone, aitransport.DonePayload{Id: sessionId, FinishReason: "stopped"}) {
				c.emitPanickedStream(sessionId)
			}
			c.logf("info", "AI 请求已停止（%s）", time.Since(started).Round(time.Millisecond))
		case err != nil:
			// 断流、有效输出停滞和临时网关错误交前端按预算续写或重发。
			var interrupted *aitransport.InterruptedToolError
			p := aitransport.NewErrorPayload(sessionId, err)
			p.ToolCallStarted = toolStarted || errors.As(err, &interrupted)
			p.Retryable = errors.Is(err, aitransport.ErrStreamTruncated) || errors.Is(err, aitransport.ErrStreamUpstreamError)
			c.emit(sessionId, aitransport.EventError, p)
			c.logf("error", "AI 请求失败（%s）：%v", time.Since(started).Round(time.Millisecond), err)
		default:
			c.logf("info", "AI 请求结束（%s）", time.Since(started).Round(time.Millisecond))
		}
	}()
	return nil
}

// sendPredict 是一次「预测下一句」请求：复用 StreamResponse 的 predict 分支，
// 但生命周期独立——20 秒总期限、不占回合租约、不写用量，失败只发一条静默 error 供前端清理。
// 校验失败直接返回错误（前端把它当「没有建议」，不展示文案）。
func (c *Chat) sendPredict(sessionId string, cfg aitransport.Config, messages []aitransport.Message, tools []aitransport.ToolDef) error {
	if !strings.HasPrefix(sessionId, aitransport.PredictIDPrefix) {
		c.logf("warn", "AI 预测跳过：请求 ID 缺少前缀（%s）", sessionId)
		return errors.New("预测请求 ID 前缀无效")
	}
	cfg.PredictNext = true
	if cfg.MaxTokens <= 0 || cfg.MaxTokens > aitransport.PredictMaxTokens {
		cfg.MaxTokens = aitransport.PredictMaxTokens
	}
	// 来源/辅助模型启用了思考也预测：预测请求一律关思考（PredictConfig 清空思考偏好字段与
	// 主轮显式关闭意图位 catalogOffRequested，保留 v2 能力投影 CatalogControl）。
	// 后面的校验失败都留日志——「用户从来看不到建议」与「根本没发请求」在界面上无法区分，
	// 诊断只能靠这条线。
	cfg = aitransport.PredictConfig(cfg)
	if err := aitransport.ValidateConfig(cfg); err != nil {
		c.logf("info", "AI 预测跳过（model=%s）：配置无效：%v", cfg.Model, err)
		return err
	}
	if fixed := aitransport.SanitizeMessages(messages); fixed > 0 {
		c.logf("warn", "预测请求包含 %d 个非法工具参数，已按 {} 兜底发送", fixed)
	}
	if err := aitransport.ValidateMessages(messages); err != nil {
		c.logf("info", "AI 预测跳过（model=%s）：消息无效：%v", cfg.Model, err)
		return err
	}
	if err := aitransport.ValidateTools(tools); err != nil {
		c.logf("info", "AI 预测跳过（model=%s）：工具定义无效：%v", cfg.Model, err)
		return err
	}
	c.logf("info", "AI 预测请求：provider=%s host=%s model=%s messages=%d tools=%d",
		aitransport.ProviderName(cfg), aitransport.BaseHost(cfg.BaseURL), cfg.Model, len(messages), len(tools))

	base, cancelCause := context.WithCancelCause(context.Background())
	ctx, cancelTimeout := context.WithTimeoutCause(base, aitransport.PredictTimeout, aitransport.ErrPredictTimeout)
	// StreamResponse 需要 CancelCauseFunc：把取消原因同时传给父 ctx 并停掉超时计时器。
	cancel := context.CancelCauseFunc(func(err error) {
		cancelCause(err)
		cancelTimeout()
	})
	entry := &aiStreamEntry{ctx: ctx, cancel: cancel}

	aiStreams.Lock()
	if old := aiStreams.entries[sessionId]; old != nil {
		old.cancel(context.Canceled)
	}
	aiStreams.entries[sessionId] = entry
	aiStreams.Unlock()

	go func() {
		defer c.recoverStream(sessionId)
		started := time.Now()
		defer func() {
			aiStreams.Lock()
			if aiStreams.entries[sessionId] == entry {
				delete(aiStreams.entries, sessionId)
			}
			aiStreams.Unlock()
			cancel(context.Canceled)
		}()
		emit := func(event string, payload any) {
			c.emit(sessionId, event, payload)
		}
		err := c.deps.Transport.StreamResponse(ctx, cancel, sessionId, cfg, messages, tools, emit, 0)
		// 预测失败不进主会话：只发一条带 ID 的 error 让发起窗口清理缓冲，
		// 用户界面上既没有提示条也没有未读；成功流由 SSE 的 done 收尾。
		if err != nil {
			message := "预测请求未完成"
			if errors.Is(context.Cause(ctx), aitransport.ErrPredictTimeout) {
				message = "预测请求超时"
			} else if !errors.Is(context.Cause(ctx), context.Canceled) {
				message = err.Error()
			}
			c.emit(sessionId, aitransport.EventError, aitransport.ErrorPayload{Id: sessionId, Message: message})
			c.logf("info", "AI 预测未完成（%s）：%v", time.Since(started).Round(time.Millisecond), err)
			return
		}
		c.logf("info", "AI 预测完成（%s）", time.Since(started).Round(time.Millisecond))
	}()
	return nil
}

// AIStop 取消匹配 sessionId 的正在进行的请求（前缀匹配支持 session.id#round）。
func (c *Chat) AIStop(sessionId string) {
	sessionId = strings.TrimSpace(sessionId)
	if sessionId == "" {
		return
	}
	var cancels []context.CancelCauseFunc
	aiStreams.Lock()
	for id, entry := range aiStreams.entries {
		if id == sessionId || strings.HasPrefix(id, sessionId+"#") {
			cancels = append(cancels, entry.cancel)
		}
	}
	aiStreams.Unlock()
	for _, cancel := range cancels {
		cancel(context.Canceled)
	}
}

// AITouchStream 重置匹配会话的空闲看门狗（sessionId 前缀匹配）。前端在工具
// 执行/等待用户输入等无网络数据阶段定期调用，避免空闲超时（可配置）误杀挂起的流。
func (c *Chat) AITouchStream(sessionId string) {
	sessionId = strings.TrimSpace(sessionId)
	if sessionId == "" {
		return
	}
	aiStreams.Lock()
	for id, entry := range aiStreams.entries {
		if id == sessionId || strings.HasPrefix(id, sessionId+"#") {
			if entry.watchdog != nil {
				idle := entry.idle
				if idle <= 0 {
					idle = aitransport.IdleTimeout // 未挂载时（旧路径/测试）退回默认
				}
				entry.watchdog.Reset(idle)
			}
		}
	}
	aiStreams.Unlock()
}

// 连通性测试口径（参考 cc-switch 的 stream_check）：只探测 Base URL 是否可达，
// 不发真实模型请求、也不请求 /models 列表——列表拉取是独立的「拉取模型列表」通道。
// - GET base（收到任意 HTTP 响应即算可达，含 401/403/404/429/5xx：端口通、网关存活）；
// - 只有 DNS / 连接被拒 / TLS / 超时等网络级错误才算失败；
// - 仅超时类抖动重试一次，避免给不可达地址做无效等待；
// - 计时取 TTFB（client.Do 收到响应头即返回，不读 body）。
// 刻意不验证鉴权与模型：可达 ≠ 配置正确，鉴权/模型有效性交给真实对话。
const (
	aiTestTimeout    = 8 * time.Second
	aiTestMaxRetry   = 1
	aiTestDegradedMs = 6000 // 可达但 TTFB 超过该值提示「较慢」，沿用 cc-switch 口径
)

// ===== 连接测试与路径（AITestConnection / AIListModels / AIAppDir / AIHomeDir / AIExePath / AIEnsureDir） =====
// AITestConnection 探测当前 Profile 的 Base URL 是否可达（不校验密钥与模型）。
func (c *Chat) AITestConnection(cfg aitransport.Config) (string, error) {
	if err := aitransport.ValidateEndpoint(cfg); err != nil {
		return "", err
	}
	client, err := aitransport.NewHTTPClient(cfg)
	if err != nil {
		return "", err
	}
	defer client.CloseIdleConnections()
	// 不跟随重定向：3xx 本身已证明可达；跟随可能撞进 /v1 ↔ /v1/ 的互跳，
	// 被超时误判为"不可达"（对齐 cc-switch 对重定向循环的处理）。
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	var lastErr error
	for attempt := 0; attempt <= aiTestMaxRetry; attempt++ {
		start := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), aiTestTimeout)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, base, nil)
		if err != nil {
			cancel()
			return "", err
		}
		// 探测请求不带鉴权头：避免把密钥发给只是"碰一下"的地址；自定义请求头
		// 也不带（网关白名单头属于真实请求语义，不应改变探测的可达性判定）。
		req.Header.Set("Accept", "*/*")
		req.Header.Set("Accept-Encoding", "identity")
		resp, err := client.Do(req)
		elapsed := time.Since(start)
		cancel()
		if err == nil {
			status := resp.StatusCode
			_ = resp.Body.Close()
			verdict := "连接正常"
			if elapsed.Milliseconds() > aiTestDegradedMs {
				verdict = "连接正常但较慢"
			}
			return fmt.Sprintf("%s（HTTP %d，耗时 %d ms）", verdict, status, elapsed.Milliseconds()), nil
		}
		lastErr = err
		if !aiTestIsTimeout(err) {
			break
		}
	}
	return "", fmt.Errorf("无法连通：%w", lastErr)
}

// aiTestIsTimeout 判断是否是值得重试的超时类网络抖动（连接被拒 / DNS 失败不重试）。
func aiTestIsTimeout(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || strings.Contains(strings.ToLower(err.Error()), "timeout")
}

// AIListModels 拉取 OpenAI 兼容端点的模型列表（Anthropic 需手动填写模型名）。
func (c *Chat) AIListModels(cfg aitransport.Config) ([]string, error) {
	if err := aitransport.ValidateEndpoint(cfg); err != nil {
		return nil, err
	}
	if aitransport.ProviderOf(cfg) == aitransport.ProviderAnthropic {
		return nil, errors.New("Anthropic 不提供模型列表接口，请手动填写模型名")
	}
	client, err := aitransport.NewHTTPClient(cfg)
	if err != nil {
		return nil, err
	}
	defer client.CloseIdleConnections()
	return c.deps.Transport.ListModels(client, cfg)
}

// AIAppDir 返回应用数据根目录（记忆 app 模式、技能 app 级目录都挂在其下）。
func (c *Chat) AIAppDir() string {
	return appdata.Root()
}

// AIHomeDir 返回当前用户主目录（用户级技能 ~/.agents/skills 解析用；失败返回空串）。
func (c *Chat) AIHomeDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Clean(home)
}

// AIExePath 返回当前可执行文件绝对路径（内置技能 {{EXE_PATH}} 占位用；失败返回空串）。
func (c *Chat) AIExePath() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return filepath.Clean(exe)
}

// AIEnsureDir 创建记忆/技能目录（MkdirAll，已存在不报错）。
func (c *Chat) AIEnsureDir(dir string) error {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return errors.New("目录路径为空")
	}
	info, err := os.Stat(dir)
	if err == nil && info.IsDir() {
		return nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("创建目录失败：%w", err)
	}
	return nil
}
