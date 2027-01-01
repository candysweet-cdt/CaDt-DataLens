package aitransport

// deps.go：宿主注入。
//
// 此前是四个包级变量（Logf / Version / LogsDir / AttachWatchdog），由根壳 init
// 逐个赋值。现在随 Transport 构造一次注入：协议构造是纯函数，宿主能力只在这里出现。

import (
	"context"
	"crypto/rand"
	"net/http"
	"os"
	"sync"
	"time"
)

// WSLease 是宿主提供的独占文本帧租约。状态只保留在同一物理连接上。
type WSLease interface {
	Read(context.Context) ([]byte, error)
	Write(context.Context, []byte) error
	Reused() bool
	State() any
	Release(bool, any)
}

// Deps 是宿主注入的引擎依赖。各项均可为空，空即对应降级：
//   - Logf 空：诊断日志静默；
//   - Version 空：User-Agent 里版本段为空；
//   - LogsDir 空：4xx 诊断转储落到系统临时目录；
//   - AttachWatchdog 空：不挂空闲看门狗（AITouchStream 也就没有可重置的对象）。
type Deps struct {
	HasSocket     func(string) bool
	AcquireSocket func(*http.Request, http.RoundTripper, string, time.Duration, int64) (WSLease, *http.Response, error)
	Logf          func(level, format string, args ...any)
	Version       string
	LogsDir       func() string
	// AttachWatchdog 按请求上下文登记空闲计时器及实际空闲期限，供 AITouchStream 重置。
	// 返回的清理函数在停止计时器前解除登记，防止晚到的心跳再次启动已停止的计时器。
	AttachWatchdog func(ctx context.Context, id string, watchdog *time.Timer, idle time.Duration) func()
}

// Transport 是 AI 传输引擎（协议构造 + SSE 解码）。无状态之外的一切宿主能力都在 deps 里。
type Transport struct {
	deps Deps
	// 主会话和工具轮共享连接池，不共享请求头、重定向策略或取消上下文。
	chatHTTP *http.Transport
	// predictCaps 记住「这个端点/model 不接受哪些预测约束字段」。键 = 限流键(rateKey) + 协议 +
	// 目录版本/revision + 实际动作与参数值（见 predictCapKey）：旧策略的 400 不污染新策略。
	// 只影响预测（普通请求不读这张表）：命中过 tool_choice / 关思考字段被拒的策略，下次直接
	// 按降级形状发，不再每条建议都白撞一次 400。容量有限，进程内有效，重启重新探测。
	predictCaps sync.Map
	wsV2        wsV2Routing // 仅通用 Responses WS：匿名会话标识与同回合重连亲和
	wsCooldown  wsCooldown  // L0：握手或协议不支持，暂用 HTTP
	wsFullOnly  wsCooldown  // L1：服务器明确拒绝增量，仍允许复用连接
}

// New 构造传输引擎。
func New(deps Deps) *Transport {
	return &Transport{deps: deps, chatHTTP: newAIHTTPTransport(chatRequestProxy), wsV2: wsV2Routing{salt: rand.Text()}}
}

func (t *Transport) logf(level, format string, args ...any) {
	if t.deps.Logf != nil {
		t.deps.Logf(level, format, args...)
	}
}

// logsDir 诊断转储目录；未注入时退到系统临时目录（测试环境）。
func (t *Transport) logsDir() string {
	if t.deps.LogsDir != nil {
		return t.deps.LogsDir()
	}
	return os.TempDir()
}
