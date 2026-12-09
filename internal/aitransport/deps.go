package aitransport

// deps.go：宿主注入。
//
// 此前是四个包级变量（Logf / Version / LogsDir / AttachWatchdog），由根壳 init
// 逐个赋值。现在随 Transport 构造一次注入：协议构造是纯函数，宿主能力只在这里出现。

import (
	"os"
	"sync"
	"time"
)

// Deps 是宿主注入的引擎依赖。四项都可为空，空即对应降级：
//   - Logf 空：诊断日志静默；
//   - Version 空：User-Agent 里版本段为空；
//   - LogsDir 空：4xx 诊断转储落到系统临时目录；
//   - AttachWatchdog 空：不挂空闲看门狗（AITouchStream 也就没有可重置的对象）。
type Deps struct {
	Logf    func(level, format string, args ...any)
	Version string
	LogsDir func() string
	// AttachWatchdog 把空闲看门狗挂到会话的流条目上，供 AITouchStream 重置
	// （internal/aichat 的流注册表）。idle 是本次请求实际生效的空闲超时
	// （用户可配 30–3600s）：AITouchStream 必须按它重置，用全局默认 300s
	// 会把用户配置双向覆盖掉。
	AttachWatchdog func(id string, watchdog *time.Timer, idle time.Duration)
}

// Transport 是 AI 传输引擎（协议构造 + SSE 解码）。无状态之外的一切宿主能力都在 deps 里。
type Transport struct {
	deps Deps
	// predictCaps 记住「这个端点/model 不接受哪些预测约束字段」（key = rateKey(cfg)）。
	// 只影响预测：命中过 tool_choice / 关思考字段被拒的端点，下次直接按降级形状发，
	// 不再每条建议都白撞一次 400。进程内有效，重启重新探测。
	predictCaps sync.Map
}

// New 构造传输引擎。
func New(deps Deps) *Transport { return &Transport{deps: deps} }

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
