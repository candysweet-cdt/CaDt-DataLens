// Package aitransport：AI 传输引擎——OpenAI / Anthropic / Responses 三套请求构造、
// SSE 解码、重试与空闲看门狗、配置校验与代理；事件名与载荷类型是绑定层与前端的事件契约。
package aitransport

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"
)

// AI 面板的 Go 侧只做两件事：双协议 HTTP + SSE 流式转发（事件归一化），
// 以及记忆/技能目录解析。Agent 编排、审批、diff 全在前端。
const (
	// IdleTimeout 是默认空闲超时（300 秒）；用户可在设置里覆盖（Config.IdleTimeoutSec）。
	IdleTimeout = 300 * time.Second
	// 空闲超时的可配置范围（秒）：最短 30 秒，最长 60 分钟。
	IdleTimeoutMinSec     = 30
	IdleTimeoutMaxSec     = 3600
	DefaultIdleTimeoutSec = 300
	aiDialTimeout         = 10 * time.Second
	aiErrorBodyLimit      = 64 << 10
	aiErrorTextLimit      = 500
	aiDefaultMaxTokens    = 4096
	aiMaxExtraHeaders     = 8
	// 插件 provider 每轮注入的请求体补丁上限（与前端 plugin-ai-providers.js 对齐）
	aiMaxExtraBodyKeys  = 32
	aiMaxExtraBodyBytes = 64 << 10
	// 账号级「系统提示词注入」文本上限（与前端 page-fields / 编辑器校验对齐）
	aiMaxSystemInjectBytes = 16 << 10
	// 单条 assistant 消息携带的工具调用数上限：防的是畸形历史（一条消息挂几百个 call），
	// 不是工具清单规模——工具定义数量本身不设上限（与 opencode / pi / ZCode / cline /
	// codex / deepseek-harness 一致，容量控制走 token 预算 + 压缩）。
	aiMaxToolCallsPerMessage = 128
	// 单次请求体积兜底（仅防爆）：同样六个参照 harness 都不设消息条数上限，条数与体积无关
	// （1000 条短消息可能很小，200 条带图消息可能上百 MB）。这里只拦「序列化后大到任何服务商
	// 都不可能接受」的请求，避免把几百 MB 的 base64 塞进 HTTP 客户端。
	aiMaxRequestBytes = 128 << 20
	aiMaxModels       = 500
	// 图片三层阈值不在本包另写一份：唯一真源在 internal/aiimagepolicy（经 AIImageLimits 投影给前端）。这里只做 Go 侧强制校验的引用，数值改在 aiimagepolicy 一处即可，前后端不会漂。
	// 视频输入（OpenAI 兼容协议的 video_url 内容段）：不做降质/截帧，体积门禁放前端，这里只兜底。Qwen-VL 系（DashScope / vLLM）实测可吃十几 MB 的 base64 视频。
	aiMaxVideosPerMessage = 1
	aiMaxVideoBase64      = 24 << 20
	// aiChunkBatchWindow 合并 ai-think/ai-chunk 的时间窗：DeepSeek reasoning 每秒可达上百个小块，逐块 EventsEmit 会造成 WebView2 IPC 洪泛、渲染进程主线程被压到流结束才消化完（思考内容表现为「全部输出完才出现」）。窗口内的同类文本合并一次发出。
	aiChunkBatchWindow = 30 * time.Millisecond

	// PredictIDPrefix 是「预测下一句」请求 ID 的前缀（docs/finished-plans/ai-next-suggestion.md）：
	// 前端用它区分预测流与主对话流（Go 广播给所有窗口，各窗口只认自己登记的完整 ID），
	// 绑定层也用它拒绝非法来源。不要改成带会话 id 的形式——AIStop(会话 id) 会按前缀误杀预测。
	PredictIDPrefix = "ai-predict-"
	// PredictMaxTokens 是预测请求的输出预算上限：一句建议本身很短，但**不少模型默认就走
	// 思考链**（实测 sensenova-6.8-flash：主轮 reasoning=true，预测请求 5–10 秒后 finish_reason
	// 直接是 length，96 token 全被思考吃掉，正文一个字都没有）。预算按「思考 + 一句话」留余量；
	// 建议正文仍由前端清洗限制在 80 字以内，调大预算不会让建议变长。
	PredictMaxTokens = 512
	// PredictTimeout 是预测请求的总期限（含准入与传输）：用户看不到结果就等于没有建议，
	// 但不能压到「必然超时」——预测请求要把整段上下文重发一遍（实测 166–528 条消息 +
	// 91 个工具定义），第三方网关的首 token 就要 5–8 秒：当日唯一成功的一次 7.759s，
	// 另外三次恰好卡在旧的 8 秒上被掐断。20 秒留出余量，晚到的建议仍可采纳（TTL 180 秒）。
	PredictTimeout = 20 * time.Second
	// AdvisorIDPrefix 是独立顾问请求的标识。前缀不含会话 id，避免主会话的停止前缀误杀顾问。
	// 顾问与普通请求共用同一个空闲超时（cfg.IdleTimeoutSec），不另设总期限。
	AdvisorIDPrefix = "ai-advisor-"
)

// ErrPredictTimeout 是预测请求超过总期限的哨兵（绑定层据此静默收尾，不向主会话报错）。
var ErrPredictTimeout = errors.New("预测请求超时")

const (
	EventChunk    = "ai-chunk"
	EventThink    = "ai-think"
	EventToolCall = "ai-toolcall"
	EventDone     = "ai-done"
	EventError    = "ai-error"
	EventRetry    = "ai-retry"
	// 服务端参数校验给出的上限（如 max_tokens 超模型上限）被自动收敛时通知前端，
	// 由前端提示用户并把该模型条目的输出窗口回写到配置。
	EventParamAdjust = "ai-param-adjust"
	// 请求因本地 RPM 限流（或 429 冻结）排队时通知前端。WaitMs=0 表示排队结束、
	// 请求已发出——前端据此收起「排队中」提示，否则用户看到的是纯空转。
	EventQueue = "ai-queue"
)

var (
	ErrIdleTimeout = errors.New("AI 响应超时（无数据）")
	// ErrStreamTruncated：流式响应在生成中途被服务端断开。具体断法有三种形态
	// （chunked 缺终止块 / 连接被重置 / 流干净关闭但没有终止事件），前端据此
	// 整轮自动重试，而不是把半截内容当完整结果落盘或把裸错误摆给用户。
	ErrStreamTruncated = errors.New("AI 流式响应被服务端提前断开")
	// ErrStreamUpstreamError：流已正常开启（HTTP 200 + SSE），但网关在流中途发了
	// error 事件且文案是网关/上游故障特征（error code: 5xx、[502]、HTTP 5xx 等）。
	// 与 unexpected EOF 同属「整轮重发即可恢复」的传输故障：HTTP 状态码层面的
	// 5xx 重试循环够不着它，必须靠这个标记让前端自动重发，而不是把 502 摆给用户。
	ErrStreamUpstreamError = errors.New("AI 流式响应在流内收到网关错误")
	errAnthropicDone       = errors.New("anthropic stream done")
	aiToolNameRule         = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// idleTimeoutError 携带本次实际生效的空闲超时秒数，文案对用户显示具体阈值；
// Is 保留 ErrIdleTimeout 哨兵语义，调用方仍可用 errors.Is 判定超时。
type idleTimeoutError struct {
	seconds int
	stream  bool
}

func (e *idleTimeoutError) Error() string {
	if e.stream {
		return fmt.Sprintf("AI 流式响应停滞（%d 秒无有效输出）", e.seconds)
	}
	return fmt.Sprintf("AI 响应超时（%d 秒无数据）", e.seconds)
}

func (e *idleTimeoutError) Is(target error) bool {
	return target == ErrIdleTimeout || (e.stream && target == ErrStreamTruncated)
}

// resolveIdleTimeout 把配置里的秒数钳到 [30, 3600]；缺省（<=0）取默认 300 秒。
func resolveIdleTimeout(sec int) time.Duration {
	if sec <= 0 {
		sec = DefaultIdleTimeoutSec
	}
	if sec < IdleTimeoutMinSec {
		sec = IdleTimeoutMinSec
	}
	if sec > IdleTimeoutMaxSec {
		sec = IdleTimeoutMaxSec
	}
	return time.Duration(sec) * time.Second
}

// Config 由前端 Profile 组装；API Key 只存在于前端内存与请求头（落盘走前端 DPAPI
// 加密的 ai-config.json），Go 侧不写入日志、不落盘。
type Config struct {
	// 仅正式推理发送点投影；不进入请求体、上游请求头或限流分桶。
	PreferWebSocket bool              `json:"preferWebSocket,omitempty"`
	WSSessionID     string            `json:"wsSessionId,omitempty"`
	WSProfileID     string            `json:"wsProfileId,omitempty"`
	WSPurpose       string            `json:"wsPurpose,omitempty"`
	Provider        string            `json:"provider"`
	BaseURL         string            `json:"baseURL"`
	APIKey          string            `json:"apiKey"`
	Model           string            `json:"model"`
	Temperature     float64           `json:"temperature"`
	MaxTokens       int               `json:"maxTokens"`
	Proxy           string            `json:"proxy,omitempty"`
	ExtraHeaders    map[string]string `json:"extraHeaders,omitempty"`
	// FullURL 把 BaseURL 视作完整端点：原样使用、不再拼接协议路径
	// （/chat/completions、/v1/messages、/responses）。给端点路径不标准的网关用
	// （参考 cc-switch 的 isFullUrl）。打开后模型列表仍按 OpenAI 兼容口径推导。
	FullURL bool `json:"fullUrl,omitempty"`
	// AccountID 是账号分组轮换（docs/unfinished-plans/ai-api-key-rotation.md）的限流分桶
	// 标识：值 = 组内成员 profile id（非密钥）。同一 baseURL+model 的两个成员各算一份
	// 配额（ratelimit.go 的 rateKey）；空值（无组单账号）退回旧口径，行为不变。
	AccountID string `json:"accountId,omitempty"`
	// ExtraBody 是插件 provider 每轮注入的请求体补丁；stream 由 aiApplyBodyPatch 强制保持 true，
	// 否则 SSE 解码会拿不到流。字段上限与合法性在 ValidateEndpoint 里校验。
	ExtraBody map[string]any `json:"extraBody,omitempty"`
	// SystemPromptInject 是账号级「系统提示词注入」：非空时每轮请求把它拼在系统提示词
	// 最前面（OpenAI 兼容并入首条 system 消息、Anthropic 并入 system 文本、Responses
	// 并入 instructions），见 aiApplySystemInject。与 ExtraBody 不同，这是正式的注入
	// 入口而不是补丁——载体键（messages/system/instructions）仍不允许由补丁覆盖。
	SystemPromptInject string `json:"systemPromptInject,omitempty"`
	Thinking           bool   `json:"thinking,omitempty"`
	ThinkingBudget     int    `json:"thinkingBudget,omitempty"`
	// ReasoningEffort 仅用于 OpenAI 兼容协议，按 reasoning_effort 原样发送。
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	// ReasoningBody 是自定义推理模式的请求体补丁（选中档位的 body）；在请求体构造后合并，
	// 骨架字段（model/messages/stream 等）由 aiApplyReasoningBody 拒绝覆盖。
	ReasoningBody map[string]any `json:"reasoningBody,omitempty"`
	// ReasoningLevels 是模型配置表（frontend model-catalog）为该模型声明的可用推理档位
	// （由低到高；含 none 表示允许关思考）。缺省/空 = 未知。预测请求据此决定关思考还是
	// 压到最低档（见 predict.go 的 predictEffort）；普通请求不用该字段。
	ReasoningLevels []string `json:"reasoningLevels,omitempty"`
	// ThinkingOff 是模型配置表按厂商方言给出的「关闭思考」请求体片段
	// （如 {"thinking":{"type":"disabled"}} / {"enable_thinking":false}）。
	// 只在 OpenAI 兼容协议且 Thinking=false 时合并；为空则回退 aiThinkingDisableParam 的按模型名推断。
	// v2（CatalogControl 非空）请求不再使用该字段。
	ThinkingOff map[string]any `json:"thinkingOff,omitempty"`
	// CatalogControl 是模型目录 v2 下发的只读能力投影（docs/unfinished-plans/model-catalog-v2.md §3.1）：
	// 只描述「当前协议对当前模型」的思考能力（effort 三态、levels、off 关闭编码、Anthropic 的
	// thinking/budget 三态）。nil 表示旧请求，维持 v1 的 ReasoningLevels / ThinkingOff 路径；
	// v2 未命中也必须传含 version/revision/protocol/model/effort=unknown 的对象，不能为空。
	// 只读、不修改；且不得透传到 HTTP 请求体。
	CatalogControl *CatalogControl `json:"catalogControl,omitempty"`
	// CatalogOffRequested 是 v2 主轮「用户显式选择关思考」的独立意图位（仅默认模式用户选「关」时为真）。
	// v2 不再用 Thinking=false 推断显式关闭，也不回退按模型名猜测；与 CatalogControl 一样不透传请求体。
	CatalogOffRequested bool `json:"catalogOffRequested,omitempty"`
	// RPMLimit 是手动设置的每分钟请求数上限（0 = 不限）。按 baseURL+model 统计，
	// 超出就在客户端排队，避免并发把接口打到 429。见 ratelimit.go。
	RPMLimit int `json:"rpmLimit,omitempty"`
	// IdleTimeoutSec 是空闲超时秒数（连续这么久无数据即中断），0 = 用默认 300 秒。
	// 实际生效值在 resolveIdleTimeout 里钳到 [30, 3600]。
	IdleTimeoutSec int `json:"idleTimeoutSec,omitempty"`
	// noStreamUsage 只在本次请求内由重试逻辑置位：网关 400 拒收 stream_options
	// （个别老 shim 会把未知字段当参数错误）时，去掉该字段再试一次。不进 JSON。
	noStreamUsage bool
	// noThinkingParam 只在本次请求内由重试逻辑置位：网关 400 拒收按模型名猜出的
	// 「关思考」参数（thinking / enable_thinking 各家方言不一）时，去掉该字段再试一次——
	// 思考回到服务端默认值，比整个请求 400 可用。不进 JSON。
	noThinkingParam bool
	// noPromptCache 只在本次请求内由重试逻辑置位：个别 Anthropic 兼容网关不认识
	// cache_control（标准字段，但实现未必跟上），400 时去掉全部缓存断点再试一次。
	// 不缓存只是贵一点，不该让对话跑不通。不进 JSON。
	noPromptCache bool
	// noToolChoice 只在预测请求内由兼容降级置位：个别 OpenAI 兼容网关只接受
	// `tool_choice: "auto"`（`none` 直接 400，实测报 "only \"auto\" is supported"）。
	// 置位后预测请求完全不带该字段；模型若真的调工具，SSE 层收到 ai-toolcall 就丢弃整条建议。
	// 不进 JSON。
	noToolChoice bool
	// PredictNext 标记这是一次「预测下一句」请求（前端 ai-next-suggestion 发起）。
	// 传输层据此启用单次发送、禁用工具、清除缓存断点与小输出预算；请求 ID 必须以
	// PredictIDPrefix 开头。普通请求恒为 false，行为与改动前完全一致。
	PredictNext bool `json:"predictNext,omitempty"`
	// BoundRoute: host-pinned endpoint; never follow redirects or dump request data.
	BoundRoute bool `json:"-"`
	// PredictSourceFragile 由绑定层在来源请求发生清洗/改写时置位：来源内容已与实际发出的
	// 请求不一致，本次主请求的完成事件不携带 SourceReusable。只用于主请求，不进 JSON。
	PredictSourceFragile bool `json:"-"`
}

// CatalogControl 是模型目录 v2 的协议级能力投影（只读，不透传请求体）。
// version 固定 2；effort 取 supported / unsupported / unknown；levels 仅在数组已知时给出
// （有序、不含 none）；off 为当前协议的显式关闭编码，缺省为空；thinking / budget 用 *bool
// 保留三态（仅 Anthropic 协议有意义）。
type CatalogControl struct {
	Version  int      `json:"version"`
	Revision int64    `json:"revision"`
	Protocol string   `json:"protocol"`
	Model    string   `json:"model"`
	Effort   string   `json:"effort"`
	Levels   []string `json:"levels,omitempty"`
	Off      string   `json:"off,omitempty"`
	Thinking *bool    `json:"thinking,omitempty"`
	Budget   *bool    `json:"budget,omitempty"`
}

// Message 是前端与 Go 之间的会话消息（规范化中间格式）。
// assistant 的 ToolCalls 为工具调用请求，role=tool 的消息用 ToolCallId 回填结果。
type Message struct {
	Role              string      `json:"role"`
	Content           string      `json:"content,omitempty"`
	Images            []ImagePart `json:"images,omitempty"`
	Videos            []ImagePart `json:"videos,omitempty"`
	ToolCalls         []ToolCall  `json:"toolCalls,omitempty"`
	ToolCallId        string      `json:"toolCallId,omitempty"`
	Name              string      `json:"name,omitempty"`
	Thinking          string      `json:"thinking,omitempty"`
	ThinkingSignature string      `json:"thinkingSignature,omitempty"`
}

type ImagePart struct {
	Mime string `json:"mime"`
	Data string `json:"data"`
}

type ToolCall struct {
	Id        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type ToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type ChunkPayload struct {
	Id    string `json:"id"`
	Delta string `json:"delta"`
}

type ToolCallPayload struct {
	Contract  *wireToolContract `json:"contract,omitempty"`
	Id        string            `json:"id"`
	Index     int               `json:"index"`
	CallId    string            `json:"callId,omitempty"`
	Name      string            `json:"name,omitempty"`
	ArgsDelta string            `json:"argsDelta,omitempty"`
}

type aiUsage struct {
	PromptTokens     int `json:"promptTokens,omitempty"`
	CompletionTokens int `json:"completionTokens,omitempty"`
	TotalTokens      int `json:"totalTokens,omitempty"`
	CachedTokens     int `json:"cachedTokens,omitempty"`
	// CacheWriteTokens 只对 Anthropic 有值（cache_creation_input_tokens）：写进提示缓存的量，
	// 与「缓存读取」分开统计，前端每轮用量浮层会单独列一行。
	CacheWriteTokens int `json:"cacheWriteTokens,omitempty"`
	// ReasoningTokens 是 completionTokens 里 provider 报告的推理 token 子集（OpenAI 系
	// completion_tokens_details.reasoning_tokens / Responses output_tokens_details）。
	// 思考链被隐藏的模型（如 o 系、部分中转）不回推理文本、只回这个计数：前端算生成速度
	// 时要把它从分子扣掉——它的耗时已包含在首 token 延迟里（分母已减），分子再算上就虚高。
	ReasoningTokens int `json:"reasoningTokens,omitempty"`
}

type DonePayload struct {
	Id string `json:"id"`
	// ThinkMs 是本次响应中可观察到的思考片段总时长，不含首包等待、正文和工具参数。
	ThinkMs           int64    `json:"thinkMs,omitempty"`
	FinishReason      string   `json:"finishReason"`
	ThinkingSignature string   `json:"thinkingSignature,omitempty"`
	Usage             *aiUsage `json:"usage,omitempty"`
	// StatusCode 是这条成功流对应的 HTTP 状态码（请求日志展示用；重试后记最终成功的响应）。
	StatusCode int `json:"statusCode,omitempty"`
	// 最终成功的那次 HTTP 请求体或 WS 业务帧，不含握手、重试及协议开销。
	Transport       string `json:"transport,omitempty"`
	ConnectionReuse string `json:"connectionReuse,omitempty"`
	SentBytes       int64  `json:"sentBytes,omitempty"`
	// NaturalEnd 表示**协议层明确的自然结束**：有终止信号、未被截断、没有拒答、
	// 没有未结清的工具调用、正文非空。它从归一化之前的原始事件判定——现有
	// finishReason 缺省或兜底成 stop，拿它反推会把截断与中止误判成自然完成。
	// 预测下一句只在 NaturalEnd 的检查点上生成候选。
	NaturalEnd bool `json:"naturalEnd,omitempty"`
	// SourceReusable 表示本次主请求实际发出的内容仍与来源快照可对齐（Go 没清洗消息、
	// 没走兼容降级、插件没改写受保护字段、请求没被重定向）。false 时来源不可用于预测。
	SourceReusable bool `json:"sourceReusable,omitempty"`
}

// InterruptedToolError 标记断流前已收到工具帧但未投递给前端的情况。
// 不能用正文断点续写替代工具轮重试。
type InterruptedToolError struct{ error }

func (e *InterruptedToolError) Unwrap() error { return e.error }

type ErrorPayload struct {
	NoReplay        bool   `json:"noReplay,omitempty"`
	ToolCallStarted bool   `json:"toolCallStarted,omitempty"`
	Id              string `json:"id"`
	Message         string `json:"message"`
	// Retryable 表示整轮重发即可恢复（目前只有流中途被掐断）：前端据此自动重试。
	Retryable bool `json:"retryable,omitempty"`
	// 持续模式的终态提示，与本轮 Retryable 独立；未知时省略。
	FailureKind  string `json:"failureKind,omitempty"`
	FailureCode  string `json:"failureCode,omitempty"`
	RetryAfterMs *int64 `json:"retryAfterMs,omitempty"`
}

type RetryPayload struct {
	Id      string `json:"id"`
	Attempt int    `json:"attempt"`
	Max     int    `json:"max"`
	DelayMs int    `json:"delayMs"`
	Reason  string `json:"reason"`
}

// QueuePayload 描述本地限流导致的排队。WaitMs 为 0 是「排队结束」的清除信号。
//
// Kind 必须区分两种性质完全不同的等待，否则前端只能把「配额已用尽 9.9 小时」
// 也写成「RPM 限流」，用户会误以为是自己请求太密：
//   - QueueKindRPM：本地滑动窗口满，等一个窗口即可（≤ 60s）
//   - QueueKindFrozen：服务端 429 的 Retry-After 回灌出的冻结期，可能长达数小时
type QueuePayload struct {
	Id     string `json:"id"`
	WaitMs int    `json:"waitMs"`
	Reason string `json:"reason,omitempty"`
	Kind   string `json:"kind,omitempty"`
}

// ParamAdjustPayload：一次请求内因服务端参数上限而自动降档的通知。
// Previous/Value 都是 max_tokens 的 token 数；前端按 Value 回写模型条目的 outputWindow。
type ParamAdjustPayload struct {
	Id       string `json:"id"`
	Model    string `json:"model"`
	Field    string `json:"field"`
	Previous int    `json:"previous"`
	Value    int    `json:"value"`
	Message  string `json:"message"`
}

type Emitter func(event string, payload any)

// aiChunkBatcher 按时间窗合并思考/正文增量。toolcall/done/error 不经批处理，
// 终端事件发出前先同步 flush，保证前端收到 done 时内容已完整。
type aiChunkBatcher struct {
	mu      sync.Mutex
	id      string
	think   strings.Builder
	content strings.Builder
	timer   *time.Timer
	// generation 用于识别已被同步 flush 作废的定时器回调。
	generation uint64
	emit       Emitter
}
