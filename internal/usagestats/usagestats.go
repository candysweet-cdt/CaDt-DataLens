// Package usagestats：AI 使用统计账本（<应用数据>/ai-usage.db，子代理与本地估算用量无法从会话重建）。
//
// 写入有两条路径：
//   - 主路径：前端在流结束（主会话 / 子代理 / 群聊 / 辅助调用）实时上报一条事实：优先用上游真实 usage，
//     上游没回（或全 0）且非报错/取消轮时当场本地估算直写库并带 usage_estimated 标记（不写回消息 JSONL）；
//   - 兜底：按「字节偏移 + 文件大小/mtime」游标增量扫描会话 JSONL，只在用户手动点「刷新」按钮时执行——
//     启动与打开面板都不自动扫 JSONL，扫描器只收真实非 0 的 usage（跳过旧估算行，不覆盖库内估算事实）。
//
// 事实永久保留：查询时间范围只是过滤条件，删会话/截断历史不回收已计入的消耗。
package usagestats

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"datalens/internal/appdata"
)

const (
	// ai-usage.db：与 ai-index.db / ai-schedule.db 同级的派生库。主会话 / 群聊的事实可从
	// 会话 JSONL 回填，但**子代理用量只存在这里**（不可重建，见 AGENTS.md 的 SQLite 例外条），
	// 所以它不进「一键清缓存」，只出现在数据条目里单独删除。
	usageDBFileName = "ai-usage.db"
	sessionsDirName = "ai-sessions"
	groupsDirName   = "ai-groups"
	sessionLogName  = "session.v1.jsonl"

	kindSession = "session"
	kindGroup   = "group"
	// 群聊的会话键前缀：与普通会话 id 空间隔离，统计里也能一眼看出是群聊。
	groupKeyPrefix = "group:"

	// 单条事实的约束：异常载荷不写库，避免一条脏数据撑爆聚合。
	maxSessionIDLen  = 128
	maxModelNameLen  = 200
	maxProviderLen   = 32
	maxTokenPerField = int64(1) << 50
	unknownModelName = "未知模型"
)

// 日志出口已上移到绑定层（Service.deps.Logf）：引擎只返回 error，
// 「失败要不要记录、记在哪」由宿主决定。

// Event 一条 assistant 回复的用量事实（库表 usage_events 的一行）。
type Event struct {
	Attribution
	ID               string `json:"id"`
	SessionID        string `json:"sessionId"`
	Ts               int64  `json:"ts"` // unix ms
	Model            string `json:"model"`
	ModelAccount     string `json:"modelAccount"` // 账号显示名（只用于展示与历史数据兜底）
	AccountID        string `json:"accountId"`    // 账号唯一 id（profile.id）；历史行为空
	Provider         string `json:"provider"`     // openai / anthropic / responses；历史行为空
	PromptTokens     int64  `json:"promptTokens"`
	CompletionTokens int64  `json:"completionTokens"`
	TotalTokens      int64  `json:"totalTokens"`
	CachedTokens     int64  `json:"cachedTokens"`
	CacheWriteTokens int64  `json:"cacheWriteTokens"`
	// ReasoningTokens 存的是「隐藏推理」量：completionTokens 里 provider 报告的推理子集，
	// 但思考文本可见时已在写入侧清零（其耗时在生成窗口内、不该从速度分子扣）。
	ReasoningTokens int64  `json:"reasoningTokens"`
	TurnMs          int64  `json:"turnMs"`  // 单轮耗时（assistant 消息的 turnMs，可为 0）
	ModelMs         int64  `json:"modelMs"` // 单次模型请求耗时（含首字等待）
	TtftMs          int64  `json:"ttftMs"`  // 首字延迟（请求发出 → 第一个 token）
	StatusCode      int    `json:"statusCode"`
	Transport       string `json:"transport"`       // http / ws-full / ws-delta；空串表示未知
	ConnectionReuse string `json:"connectionReuse"` // new / reused；空串表示未知
	SentBytes       int64  `json:"sentBytes"`       // 0 表示未知
	// UsageEstimated 标记 token 数为流结束时本地估算（上游未回 usage），仅作轻量标记展示，不写回消息 JSONL。
	UsageEstimated bool `json:"usageEstimated"`
}

// RecordInput 前端 AIUsageStatsRecord 的上报载荷。
type RecordInput struct {
	Review          *suggestionReview `json:"review"`
	SuggestionEvent string            `json:"suggestionEvent"`
	SavedChars      int64             `json:"savedChars"`
	Attribution
	SessionID       string      `json:"sessionId"`
	MessageID       string      `json:"messageId"`
	Ts              int64       `json:"ts"`
	Model           string      `json:"model"`
	ModelAccount    string      `json:"modelAccount"`
	AccountID       string      `json:"accountId"`
	Provider        string      `json:"provider"`
	TurnMs          int64       `json:"turnMs"`
	ModelMs         int64       `json:"modelMs"`
	TtftMs          int64       `json:"ttftMs"`
	StatusCode      int         `json:"statusCode"`
	Transport       string      `json:"transport"`
	ConnectionReuse string      `json:"connectionReuse"`
	SentBytes       int64       `json:"sentBytes"`
	Usage           *UsageField `json:"usage"`
	UsageEstimated  bool        `json:"usageEstimated"`
}

// UsageField 与前端 assistant.usage 的字段一一对应。
type UsageField struct {
	PromptTokens     int64 `json:"promptTokens"`
	CompletionTokens int64 `json:"completionTokens"`
	TotalTokens      int64 `json:"totalTokens"`
	CachedTokens     int64 `json:"cachedTokens"`
	CacheWriteTokens int64 `json:"cacheWriteTokens"`
	ReasoningTokens  int64 `json:"reasoningTokens"`
}

// Summary 顶部指标卡（除 Today* 外均为全历史口径，与热力图同一份数据）。
type Summary struct {
	TotalTokens       int64  `json:"totalTokens"`
	PeakDayTokens     int64  `json:"peakDayTokens"`
	PeakDay           string `json:"peakDay"`
	LongestSessionMs  int64  `json:"longestSessionMs"` // 最长单轮耗时；无 turnMs 时回退会话首末跨度
	CurrentStreakDays int    `json:"currentStreakDays"`
	LongestStreakDays int    `json:"longestStreakDays"`
	ActiveDays        int    `json:"activeDays"`
	TotalSessions     int    `json:"totalSessions"`
	TotalRequests     int    `json:"totalRequests"`
	FirstDay          string `json:"firstDay"`
	LastDay           string `json:"lastDay"`
	TodayTokens       int64  `json:"todayTokens"`   // 今日 0 点至今消耗的 token（本地时区）
	TodayRequests     int    `json:"todayRequests"` // 今日 0 点至今的请求数
}

// HeatmapDay 热力图的一格（日级）。
type HeatmapDay struct {
	Date     string `json:"date"`
	Tokens   int64  `json:"tokens"`
	Requests int    `json:"requests"`
}

// Heatmap 连续日期序列；前端负责 53 周对齐与每日/每周/累计切换。
type Heatmap struct {
	StartDate string       `json:"startDate"`
	EndDate   string       `json:"endDate"`
	MaxTokens int64        `json:"maxTokens"`
	Days      []HeatmapDay `json:"days"`
}

// ModelTokens 某天某个模型的 token 数。
type ModelTokens struct {
	Model  string `json:"model"`
	Tokens int64  `json:"tokens"`
}

// DailyModel 每日按模型拆分（趋势图数据源）。
type DailyModel struct {
	Date   string        `json:"date"`
	Models []ModelTokens `json:"models"`
}

// HourlyModel 24 小时滚动窗口里的一个整点小时按模型拆分（hour 为本地时区 0–23，date 为本地日期
// YYYY-MM-DD——窗口跨午夜时仅靠 hour 分不开昨天与今天；「24 小时」范围趋势图数据源）。
type HourlyModel struct {
	Hour   int           `json:"hour"`
	Date   string        `json:"date"`
	Models []ModelTokens `json:"models"`
}

// ModelUsage 环形图与列表的一行（按查询范围聚合）。
type ModelUsage struct {
	Model        string  `json:"model"`
	Tokens       int64   `json:"tokens"`
	InputTokens  int64   `json:"inputTokens"`
	OutputTokens int64   `json:"outputTokens"`
	Requests     int     `json:"requests"`
	Share        float64 `json:"share"`
}

// DimensionUsage 按「账号 / 用途」聚合的一行（环形图与列表共用）。
// Key 是稳定身份（账号 = 库里的 account_id，历史行为空时退回名字），Label 只用于展示。
type DimensionUsage struct {
	Key          string  `json:"key"`
	Label        string  `json:"label"`
	Tokens       int64   `json:"tokens"`
	InputTokens  int64   `json:"inputTokens"`
	OutputTokens int64   `json:"outputTokens"`
	Requests     int     `json:"requests"`
	Share        float64 `json:"share"`
}

// Snapshot 统计面板一次查询的完整结果。
// Summary/Heatmap 恒为全历史；DailyModelUsage/Models/Accounts 按 Range 过滤。
// Error 只由绑定壳在查询失败时填入，引擎自身恒为空。
type Snapshot struct {
	Reviews         []suggestionReview `json:"reviews,omitempty"`
	Suggestions     map[string]int64   `json:"suggestions,omitempty"`
	GeneratedAt     int64              `json:"generatedAt"`
	Range           string             `json:"range"`
	Summary         Summary            `json:"summary"`
	Heatmap         Heatmap            `json:"heatmap"`
	DailyModelUsage []DailyModel       `json:"dailyModelUsage"`
	HourlyUsage     []HourlyModel      `json:"hourlyUsage"` // 24h 滚动窗口逐小时分模型 token（仅 24h 范围填充）
	Models          []ModelUsage       `json:"models"`
	Accounts        []DimensionUsage   `json:"accounts"`
	Purposes        []DimensionUsage   `json:"purposes"`  // 按用途（常规对话 / 预测下一句 / 标题 / 分类器 / 压缩）聚合
	AllModels       []string           `json:"allModels"` // 全历史用过的模型（请求日志筛选下拉用）
	Error           string             `json:"error,omitempty"`
}

// RequestRow 请求日志的一行（一条 usage 事实的展示字段）。
type RequestRow struct {
	Attribution
	Ts               int64  `json:"ts"`
	Model            string `json:"model"`
	ModelAccount     string `json:"modelAccount"`
	AccountID        string `json:"accountId"`
	Provider         string `json:"provider"`
	PromptTokens     int64  `json:"promptTokens"`
	CompletionTokens int64  `json:"completionTokens"`
	CachedTokens     int64  `json:"cachedTokens"`
	CacheWriteTokens int64  `json:"cacheWriteTokens"`
	ReasoningTokens  int64  `json:"reasoningTokens"`
	ModelMs          int64  `json:"modelMs"`
	TtftMs           int64  `json:"ttftMs"`
	StatusCode       int    `json:"statusCode"`
	Transport        string `json:"transport"`
	ConnectionReuse  string `json:"connectionReuse"`
	SentBytes        int64  `json:"sentBytes"`
	UsageEstimated   bool   `json:"usageEstimated"`
}

// RequestPage 请求日志分页结果；Total 是全部历史条数。
type RequestPage struct {
	Items  []RequestRow `json:"items"`
	Total  int64        `json:"total"`
	Offset int          `json:"offset"`
	Limit  int          `json:"limit"`
	Error  string       `json:"error,omitempty"`
}

// RequestFilter 请求日志筛选条件：Model 精确匹配模型名，Query 模糊匹配模型/账号/供应商，
// Kind 精确匹配 call_kind（predict/title/classifier/compact/advisor），Range 取 "" / "all" 或 24h/7d/30d。
type RequestFilter struct {
	Model string `json:"model"`
	Query string `json:"query"`
	Range string `json:"range"`
	Kind  string `json:"kind"`
}

var (
	mu       sync.RWMutex
	dbHandle *sql.DB
	// syncMu 串行化本进程的扫描（打开面板与刷新按钮可能撞车）。
	syncMu sync.Mutex
	// dataRoot 应用数据根；测试替换（默认 appdata.Root）。
	dataRoot = appdata.Root
)

// Path 返回派生库路径；应用数据目录不可用时为空。
func Path() string {
	root := dataRoot()
	if root == "" {
		return ""
	}
	return filepath.Join(root, usageDBFileName)
}

// Start 初始化派生库（建表）。不启动任何后台扫描：JSONL 兜底同步只在用户手动点「刷新」
// 按钮时由前端调用 SyncAll 触发（日常事实全靠流结束实时上报直写库）。
func Start() error { return ensureDB() }

// Close 释放库句柄（设置 → 存储与清理删 ai-usage.db 前调用）。
// 关闭必须在写锁内完成：withDB 的读者持读锁跑完整个操作，Close 等它们结束再关，
// 否则会出现「取到句柄 → 连接已关 → Exec 报 database is closed」，
// 而子代理用量只存在这个库里（不可重建），一丢就是永久丢失。
func Close() {
	mu.Lock()
	defer mu.Unlock()
	if dbHandle != nil {
		_ = dbHandle.Close()
		dbHandle = nil
	}
}

// Record 写入一条前端上报的用量事实（幂等，失败只记日志由绑定层吞掉）。
func Record(payloadJSON string) error {
	var in RecordInput
	if err := json.Unmarshal([]byte(payloadJSON), &in); err != nil {
		return fmt.Errorf("载荷不是合法 JSON: %w", err)
	}
	if in.SuggestionEvent == "review" || in.SuggestionEvent == "unreview" {
		return writeSuggestionReview(in)
	}
	if in.SuggestionEvent != "" {
		return recordSuggestion(in)
	}
	ev, err := eventFromInput(in)
	if err != nil {
		return err
	}
	return upsertEvent(ev)
}

// LoadSnapshot 按查询范围返回统计快照（读日汇总表 usage_daily + 轻量极值查询，不触发扫描、不拉全表事实行）。
func LoadSnapshot(rangeKey string) (Snapshot, error) {
	return loadSnapshotDaily(rangeKey)
}

// LoadRequests 按时间倒序分页读取请求日志（只读库，不触发扫描）。
func LoadRequests(offset, limit int, filter RequestFilter) (RequestPage, error) {
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 {
		limit = 10
	}
	if limit > 200 {
		limit = 200
	}
	filter.Model = strings.TrimSpace(filter.Model)
	filter.Query = strings.TrimSpace(filter.Query)
	filter.Kind = strings.TrimSpace(filter.Kind)
	items, total, err := loadRequestRows(offset, limit, filter)
	if err != nil {
		return RequestPage{}, err
	}
	return RequestPage{Items: items, Total: total, Offset: offset, Limit: limit}, nil
}

// SyncAll 增量扫描全部会话/群聊 JSONL（补历史漏报的真实 usage），只在用户手动点「刷新」按钮时调用。
func SyncAll() error {
	if err := ensureDB(); err != nil {
		return err
	}
	syncMu.Lock()
	defer syncMu.Unlock()
	// 一轮只做「1 次游标查询 + N 次 stat」：没变化的文件直接跳过，不读内容。
	states, err := loadSyncStates()
	if err != nil {
		return err
	}
	logs := collectSessionLogs()
	found := make(map[string]bool, len(logs))
	imported := 0
	failed := 0
	var firstErr error
	for _, item := range logs {
		found[item.ID] = true
		n, err := syncSessionLog(item, states)
		if err != nil {
			failed++
			if firstErr == nil {
				firstErr = fmt.Errorf("%s: %w", item.ID, err)
			}
			continue
		}
		imported += n
	}
	pruneSyncStates(found)
	if firstErr != nil {
		return fmt.Errorf("%d 个会话扫描失败（首个：%w）", failed, firstErr)
	}
	return nil
}

// eventFromInput 把上报载荷归一成事实（纯函数，供测试）。
func eventFromInput(in RecordInput) (Event, error) {
	sessionID := strings.TrimSpace(in.SessionID)
	if sessionID == "" || len(sessionID) > maxSessionIDLen {
		return Event{}, errors.New("sessionId 为空或过长")
	}
	if in.Usage == nil {
		return Event{}, errors.New("usage 为空")
	}
	ts := in.Ts
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	} else if ts < 1e12 {
		ts *= 1000 // 兼容秒级时间戳
	}
	model := clampText(strings.TrimSpace(in.Model), maxModelNameLen)
	if model == "" {
		model = unknownModelName
	}
	ev := Event{
		Attribution:      in.Attribution,
		SessionID:        sessionID,
		Ts:               ts,
		Model:            model,
		ModelAccount:     clampText(strings.TrimSpace(in.ModelAccount), maxModelNameLen),
		AccountID:        clampText(strings.TrimSpace(in.AccountID), maxModelNameLen),
		Provider:         clampText(strings.TrimSpace(in.Provider), maxProviderLen),
		PromptTokens:     clampTokens(in.Usage.PromptTokens),
		CompletionTokens: clampTokens(in.Usage.CompletionTokens),
		TotalTokens:      clampTokens(in.Usage.TotalTokens),
		CachedTokens:     clampTokens(in.Usage.CachedTokens),
		CacheWriteTokens: clampTokens(in.Usage.CacheWriteTokens),
		ReasoningTokens:  clampTokens(in.Usage.ReasoningTokens),
		TurnMs:           clampTokens(in.TurnMs),
		ModelMs:          clampTokens(in.ModelMs),
		TtftMs:           clampTokens(in.TtftMs),
		StatusCode:       clampStatusCode(in.StatusCode),
		UsageEstimated:   in.UsageEstimated,
	}
	ev.setTransport(in.Transport, in.ConnectionReuse, in.SentBytes)
	if ev.TotalTokens <= 0 {
		ev.TotalTokens = ev.PromptTokens + ev.CompletionTokens
	}
	// 幂等键：默认「会话 + 消息时间戳」，与 JSONL 兜底扫描一致。
	// 群聊传 messageId（消息 gid）时优先用它——gid 是持久化的稳定 id，
	// 不依赖 ts 精度，主路径与扫描侧仍能对齐到同一行。
	if messageID := clampText(strings.TrimSpace(in.MessageID), 256); messageID != "" {
		ev.ID = sessionID + ":" + messageID
	} else {
		ev.ID = fmt.Sprintf("%s:%d", sessionID, ts)
	}
	return ev, nil
}

// setTransport 让实时上报与两种 JSONL 回填共用白名单；旧消息不从状态码或供应商猜测传输方式。
func (ev *Event) setTransport(transport, reuse string, sentBytes int64) {
	switch transport {
	case "http", "ws-full", "ws-delta":
		ev.Transport = transport
	default:
		ev.Transport = ""
	}
	switch reuse {
	case "new", "reused":
		ev.ConnectionReuse = reuse
	default:
		ev.ConnectionReuse = ""
	}
	ev.SentBytes = max(sentBytes, 0)
}

func clampTokens(v int64) int64 {
	if v <= 0 {
		return 0
	}
	if v > maxTokenPerField {
		return maxTokenPerField
	}
	return v
}

// clampStatusCode 只接受 HTTP 状态码范围；0 表示「未记录」。
func clampStatusCode(v int) int {
	if v < 100 || v > 599 {
		return 0
	}
	return v
}

func clampText(v string, max int) string {
	if len(v) <= max {
		return v
	}
	// 按字节截断可能切开多字节字符；模型名以 ASCII 为主，回退到合法前缀即可。
	return strings.ToValidUTF8(v[:max], "")
}
