package aitransport

// predict.go：「预测下一句」（主动推荐）请求的准入、约束与单次发送。
//
// 与普通请求的三点差异，全部收在本文件里：
// 1. 请求形态：所有端点都允许发预测（放开登记表；真实用户大量使用第三方
//     兼容网关，逐一登记既追不上也拦掉了主场景）。来源/辅助任务模型启用了思考也照发——
//     PredictConfig 先把思考配置清空，再按协议下发显式关思考字段（predictThinkingOffFields）；
//     其余靠下面的最终约束 + 回读校验兜底：网关忽略 tool_choice、拒绝小预算或返回非 SSE
//     都按「没有建议」结束，并留诊断日志。
//  2. 最终约束：插件补丁合并之后、序列化之前统一落 tool_choice=none、小输出预算、
//     清除全部缓存断点，并回读校验。补丁改写了受保护字段时整次预测拒绝，不静默改源。
//  3. 一次发送：不排队、不重试、不跟随重定向、不回灌 429 冻结；总期限由绑定层控制。
//
// 主请求路径不受影响：PredictNext 为 false 时只多做一次「插件补丁是否改写受保护字段」
// 的只读检查（用于标记来源不可复用），请求构造、重试与限流全部走原路。

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

var (
	// errPredictToolCall：服务端仍输出了工具调用。整条建议不可信，立即取消并丢弃。
	errPredictToolCall = errors.New("预测请求返回了工具调用，已丢弃")
	// errPredictNoSlot：预测没有拿到准入名额（RPM 不足、已冻结、同键已有预测在途）。
	errPredictNoSlot = errors.New("预测请求未获准入")
)

// predictProtectedPatchKeys 是「预测期间不允许插件改写」的请求体字段。
// 命中任意一个都跳过整次预测：这些字段决定上下文是否同源，静默改写会让建议基于
// 用户没看到的内容。cache 类键另按子串命中（prompt_cache_key / retention 等方言）。
var predictProtectedPatchKeys = map[string]bool{
	"model":                 true,
	"messages":              true,
	"input":                 true,
	"system":                true,
	"instructions":          true,
	"tools":                 true,
	"tool_choice":           true,
	"max_tokens":            true,
	"max_completion_tokens": true,
	"max_output_tokens":     true,
	"temperature":           true,
	"top_p":                 true,
	"thinking":              true,
	"enable_thinking":       true,
	"reasoning":             true,
	"reasoning_effort":      true,
	"store":                 true,
	"cache_control":         true,
}

// PredictConfig 把来源（或辅助任务模型）的配置收敛成预测请求的形状：思考的「偏好」一律清空，
// 但保留模型配置表下发的两项**能力**信息——ReasoningLevels（档位表，含 none = 允许关思考）
// 与 ThinkingOff（配置表声明的显式关闭片段，如 DeepSeek 的 thinking.type=disabled）。
// 预测只回一句正文（PredictMaxTokens），思考链会把预算烧光；来源是否显式启用了思考不改变
// 这一点——主请求沿用来源的思考配置，预测请求按模型配置表尽快关掉思考：
//   - 清字段：Anthropic 的 thinking 预算大于 512 token 会直接 400；自定义推理映射
//     （ReasoningBody，选中档位的请求体补丁）会把思考重新开启，不能让插件/档位覆盖掉；
//   - 之后 predictFinalize 按配置表能力决定最终字段：有显式关闭片段（ThinkingOff，可关写在
//     模型配置里）→ 只发关闭片段；档位表含 none 或未知 → reasoning_effort=none /
//     reasoning.effort=none（+ 方言字段）；有档位但不含 none 且不可关 → 最低档；
//     网关 4xx 点名 thinking/reasoning 时由 streamPredict 的兼容降级摘掉重发一次。
//
// 只改思考偏好字段；ReasoningLevels / ThinkingOff 保留（决定用哪个关闭通道或最低档），
// 模型、端点、工具与历史保持来源原样。v2 请求（CatalogControl 非空）保留能力投影，
// 清掉 v1 专用的 ThinkingOff 与主轮显式关闭意图位 CatalogOffRequested（预测独立决策）。
// 幂等；不重置已经生效的降级状态（noThinkingParam / noToolChoice），也不原地改配置或切片。
// 调用方必须在 ValidateConfig 之前调用（否则 Anthropic 的 Thinking 预算会拿 512 的预测上限去校验）。
func PredictConfig(cfg Config) Config {
	cfg.Thinking = false
	cfg.ThinkingBudget = 0
	cfg.ReasoningEffort = ""
	cfg.ReasoningBody = nil
	cfg.CatalogOffRequested = false
	if cfg.CatalogControl != nil {
		// v2 不再使用 v1 的关闭片段（能力由 CatalogControl 决定）。
		cfg.ThinkingOff = nil
		return cfg
	}
	// v1：走通用 effort=none 通道（档位表明确含 none）或 Responses 协议时清掉方言关闭片段：
	// 构建阶段（aiBuildOpenAIBody 的 Thinking=false 分支）会直接合并 ThinkingOff，和 effort 通道
	// 同时出现会打架。其余（配置表显式声明可关）保留片段，构建与 predictFinalize 都用它。
	if ProviderOf(cfg) == ProviderResponses {
		cfg.ThinkingOff = nil
	} else if ProviderOf(cfg) != ProviderAnthropic {
		if levels := normalizePredictLevels(cfg.ReasoningLevels); len(levels) > 0 && levels[0] == "none" {
			cfg.ThinkingOff = nil
		}
	}
	return cfg
}

// predictEffortOrder 是模型配置表档位 id 的顺序（由低到高；none 表示可关思考），
// 与前端 core/reasoning/levels.ts 的 REASONING_LEVEL_TABLE 对齐（档位 id 即下发值）。
var predictEffortOrder = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max"}

// normalizePredictLevels 过滤配置表档位里的未知 id、去重并按从低到高排序（none 最前）。
func normalizePredictLevels(raw []string) []string {
	seen := make(map[string]bool, len(raw))
	for _, item := range raw {
		id := strings.ToLower(strings.TrimSpace(item))
		for _, valid := range predictEffortOrder {
			if id == valid {
				seen[id] = true
				break
			}
		}
	}
	var out []string
	for _, id := range predictEffortOrder {
		if seen[id] {
			out = append(out, id)
		}
	}
	return out
}

// predictEffort 决定预测请求的思考档位（OpenAI 兼容 / Responses 下发 effort；Anthropic 不
// 显式下发 thinking 即关思考，不走这里）。依据是模型配置表经 Config.ReasoningLevels 下发的
// 该模型可用档位：
//   - 含 none（配置表明确允许关思考）→ none；
//   - 有档位但不含 none（如 deepseek-v4.1-flash 的 low/high/max、deepseek-v4-pro 的 high/max）
//     → 最低档：发 none 会被服务商 400，降级后模型默认思考反而把 512 预算烧光；
//   - 未知（没命中配置表 / 配置表没写档位 / 档位全是未知值）→ none（通用配置关思考）。
func predictEffort(cfg Config) string {
	levels := normalizePredictLevels(cfg.ReasoningLevels)
	if len(levels) == 0 || levels[0] == "none" {
		return "none"
	}
	return levels[0]
}

// predictOffFragment 返回模型配置表声明的「显式关闭思考」请求体片段（Config.ThinkingOff，
// 由前端按目录条目的 thinkingToggle / thinkingOffParam 算出——是否允许关思考写在模型配置里）。
// 返回 nil 表示该模型在配置表里没有显式关闭通道，交给 predictEffort 的档位规则：
//   - Responses 协议不走这里：它关思考只有 reasoning.effort=none 一种表达（档位表由前端补 none）；
//   - 档位表明确含 none（非 Anthropic）→ 走通用 effort=none 通道，不再叠方言片段；
//   - 其余有片段 → 返回副本，预测优先用它（如 DeepSeek OpenAI 格式 thinking.type=disabled、
//     Qwen enable_thinking=false）。
func predictOffFragment(cfg Config) map[string]any {
	if len(cfg.ThinkingOff) == 0 {
		return nil
	}
	provider := ProviderOf(cfg)
	if provider == ProviderResponses {
		return nil
	}
	if provider != ProviderAnthropic {
		if levels := normalizePredictLevels(cfg.ReasoningLevels); len(levels) > 0 && levels[0] == "none" {
			return nil
		}
	}
	out := make(map[string]any, len(cfg.ThinkingOff))
	for key, value := range cfg.ThinkingOff {
		out[key] = value
	}
	return out
}

// predictPatchIssue 返回第一个不该出现在预测请求里的插件补丁键；空串表示通过。
func predictPatchIssue(patch map[string]any) string {
	for key := range patch {
		lower := strings.ToLower(strings.TrimSpace(key))
		if predictProtectedPatchKeys[lower] || strings.Contains(lower, "cache") {
			return key
		}
	}
	return ""
}

// predictCacheCarriers 返回协议里允许出现 cache_control 的容器：顶层、system 块、
// 工具定义、消息内容块。**不进入 tools[].function.parameters / input_schema**——
// 那是用户的 JSON Schema，属性名可能就叫 cache_control，按字符串递归会误删工具参数定义。
func predictCacheCarriers(payload map[string]any) []map[string]any {
	carriers := []map[string]any{payload}
	for _, key := range []string{"system", "tools"} {
		switch items := payload[key].(type) {
		case []map[string]any:
			carriers = append(carriers, items...)
		case []any:
			for _, raw := range items {
				if block, ok := raw.(map[string]any); ok {
					carriers = append(carriers, block)
				}
			}
		}
	}
	if messages, ok := payload["messages"].([]map[string]any); ok {
		for _, message := range messages {
			blocks, _ := message["content"].([]any)
			for _, raw := range blocks {
				if block, ok := raw.(map[string]any); ok {
					carriers = append(carriers, block)
				}
			}
		}
	} else if messages, ok := payload["messages"].([]any); ok {
		for _, rawMessage := range messages {
			message, ok := rawMessage.(map[string]any)
			if !ok {
				continue
			}
			blocks, _ := message["content"].([]any)
			for _, raw := range blocks {
				if block, ok := raw.(map[string]any); ok {
					carriers = append(carriers, block)
				}
			}
		}
	}
	return carriers
}

// stripCacheControl 删除协议允许位置的 cache_control（Anthropic 显式缓存）。
// 只要留一个断点，冷缓存或过期时就会产生写入；预测请求不加、也不继承任何写入控制。
func stripCacheControl(payload map[string]any) {
	for _, carrier := range predictCacheCarriers(payload) {
		delete(carrier, "cache_control")
	}
}

// predictCacheControlCount 统计协议位置里的 cache_control 断点数（最终校验用）。
func predictCacheControlCount(payload map[string]any) int {
	n := 0
	for _, carrier := range predictCacheCarriers(payload) {
		if _, has := carrier["cache_control"]; has {
			n++
		}
	}
	return n
}

// predictThinkingOffKeys 是预测请求用来「别思考」的字段名。字段名不是 OpenAI 规范的一部分，
// 各家网关各认一套（见 aiThinkingDisableParam 的方言表），所以这里同时给出通用字段：
// `reasoning_effort` 是 OpenAI 官方字段，Responses 用 `reasoning.effort`。网关不认时
// 一起摘掉重发一次（predictRejectsThinkingAction 判定）。
//
// 为什么：建议只要一句正文，思考链会把小预算烧光。实测 sensenova-6.8-flash 默认思考，
// 96/512 token 预算先被 reasoning 吃满，finish_reason=length、正文为空——5–10 秒只换来「没有建议」。
// 同行（Zed 的 Zeta、Cursor 的 Fusion）都是为这个场景训练的**不思考**小模型，延迟以毫秒计。
// 只在 predictEffort 判为 none（模型配置表允许关思考或未知）时调用；配置表有档位但不含
// none 的模型改发最低档（见 predictFinalize）。
func predictThinkingOffFields(provider ProviderKind, model string) map[string]any {
	switch provider {
	case ProviderAnthropic:
		// Anthropic 不显式下发 thinking 就不思考；PredictConfig 已清掉 Thinking/ThinkingBudget。
		return nil
	case ProviderResponses:
		return map[string]any{"reasoning": map[string]any{"effort": "none"}}
	}
	fields := map[string]any{"reasoning_effort": "none"}
	if key, value := aiThinkingDisableParam(model); key != "" {
		fields[key] = value
	}
	return fields
}

// 预测请求的关思考字段拒绝判定见 predict_control.go 的 predictRejectsThinkingAction：
// 只在本次确实发了动作（非 omit）且 4xx 明确点名相应字段时触发兼容降级。

// predictRejectsToolChoice：4xx 错误体点名 tool_choice，说明网关不接受我们强行下发的
// `tool_choice: none`。实测某 OpenAI 兼容网关只支持 `"auto"`：
// `only "auto" is supported for tool_choice. "none", "required", and named function
// choices are not currently supported`。命中后置位 cfg.noToolChoice、不带该字段重发一次。
// 代价是模型可能真的调工具——SSE 层收到 ai-toolcall 就整条建议丢弃，不会污染对话。
func predictRejectsToolChoice(code int, body []byte) bool {
	if code != http.StatusBadRequest && code != http.StatusUnprocessableEntity {
		return false
	}
	return strings.Contains(strings.ToLower(aiStatusErrorBodyText(code, body)), "tool_choice")
}

// predictFinalize 在 ExtraBody 补丁之后、序列化之前落下预测约束，并回读校验。
// 顺序不能反：先打补丁再落约束，补丁就无法覆盖工具开关、输出预算与缓存策略。
// 思考动作在这里只算一次（v1 走 predictOffFragment / predictEffort，v2 走能力投影决策表），
// 落字段与回读校验共用同一个动作；非法投影直接拒绝构造，不回退 v1 猜测。
func predictFinalize(payload map[string]any, provider ProviderKind, tools []ToolDef, patch map[string]any, cfg Config) error {
	action, err := predictThinkingAction(cfg, provider)
	if err != nil {
		return err
	}
	if issue := predictPatchIssue(patch); issue != "" {
		return fmt.Errorf("插件补丁改写了预测不可变字段：%s", issue)
	}
	if len(tools) > 0 && !cfg.noToolChoice {
		if provider == ProviderAnthropic {
			payload["tool_choice"] = map[string]any{"type": "none"}
		} else {
			payload["tool_choice"] = "none"
		}
	} else {
		// 两种情况都不下发该字段：无工具定义时部分端点点名报错；网关明确只支持 "auto" 时
		// （cfg.noToolChoice，由 4xx 降级置位）我们宁可不下发也不假装能禁用工具。
		delete(payload, "tool_choice")
	}
	if cfg.noToolChoice {
		// 连工具定义一起摘掉：留着 tools 就等于把 tool_choice 交给服务端默认的 "auto"，
		// 模型很可能真去调工具，我们只能在 SSE 层把整条建议丢掉——白等 5–10 秒还看不到东西。
		// 建议只要一句正文，工具定义在这里没有任何用处。
		delete(payload, "tools")
	}
	switch provider {
	case ProviderAnthropic:
		payload["max_tokens"] = PredictMaxTokens
		stripCacheControl(payload)
	case ProviderResponses:
		payload["max_output_tokens"] = PredictMaxTokens
	default:
		payload["max_tokens"] = PredictMaxTokens
	}
	payload["stream"] = true
	// 思考参数放在最后落定：先在顶层清掉 thinking / enable_thinking / reasoning_effort / reasoning
	// 四键（构建期下发的方言猜测、补丁残留一并清掉），再仅按选定动作写一次。
	// omit 四键全缺；disable / effort 四键投影精确等于动作预期（validatePredictPayload 回读比对）。
	// v1 优先级不变（ThinkingOff 显式关闭片段优先于档位规则）；v2 由能力投影决策表决定。
	writeThinkingAction(payload, action)
	return validatePredictPayload(payload, provider, tools, cfg, action)
}

// predictBudget 取输出预算：直接构造的 map 里是 int，JSON 往返后是 float64。
func predictBudget(value any) (int, bool) {
	switch typed := value.(type) {
	case int:
		return typed, true
	case float64:
		if typed == float64(int(typed)) {
			return int(typed), true
		}
	}
	return 0, false
}

// validatePredictPayload 回读最终请求体：任何一项不符就不发（宁可没有建议）。
// action 是构造阶段算出的思考动作（与落字段共用），这里独立比对实际四键投影。
// 不递归改历史消息或工具 Schema：只检查顶层字段与协议位置的缓存断点。
func validatePredictPayload(payload map[string]any, provider ProviderKind, tools []ToolDef, cfg Config, action thinkingAction) error {
	if stream, ok := payload["stream"].(bool); !ok || !stream {
		return errors.New("预测请求必须流式")
	}
	if err := validateThinkingProjection(payload, action); err != nil {
		return err
	}
	if provider == ProviderAnthropic {
		// Messages 只允许明确声明的 disabled：禁止 enabled / adaptive / 预算字段。
		if raw, has := payload["thinking"]; has {
			block, ok := raw.(map[string]any)
			if !ok || len(block) != 1 || block["type"] != "disabled" {
				return errors.New("预测请求的 Anthropic thinking 只允许明确的 disabled")
			}
		}
	}
	limitKey := "max_tokens"
	if provider == ProviderResponses {
		limitKey = "max_output_tokens"
	}
	if limit, ok := predictBudget(payload[limitKey]); !ok || limit != PredictMaxTokens {
		return fmt.Errorf("预测输出预算必须为 %d", PredictMaxTokens)
	}
	if len(tools) > 0 && !cfg.noToolChoice {
		if provider == ProviderAnthropic {
			choice, ok := payload["tool_choice"].(map[string]any)
			if !ok || choice["type"] != "none" {
				return errors.New("预测请求必须禁用工具（tool_choice=none）")
			}
		} else if payload["tool_choice"] != "none" {
			return errors.New("预测请求必须禁用工具（tool_choice=none）")
		}
	}
	if cfg.noToolChoice {
		// 降级后必须真的没带：留着就等于把约束交给服务端默认值而不自知。
		if _, has := payload["tool_choice"]; has {
			return errors.New("预测请求降级后不得携带 tool_choice")
		}
		if _, has := payload["tools"]; has {
			return errors.New("预测请求降级后不得携带工具定义")
		}
	}
	if n := predictCacheControlCount(payload); n > 0 {
		return fmt.Errorf("预测请求不得携带缓存断点（实际 %d 个）", n)
	}
	if defs, ok := payload["tools"]; ok && defs != nil {
		if list, ok := defs.([]any); ok && len(list) != len(tools) {
			return errors.New("预测请求的工具定义被改写")
		}
		if list, ok := defs.([]map[string]any); ok && len(list) != len(tools) {
			return errors.New("预测请求的工具定义被改写")
		}
	}
	return nil
}

// predictRedirected：主请求被跟随重定向后，实际生效的端点与快照不一致，来源不可复用。
func predictRedirected(req, resp *http.Request) bool {
	if req == nil || req.URL == nil || resp == nil || resp.URL == nil {
		return false
	}
	return req.URL.String() != resp.URL.String()
}

// predictCapabilities 是「这个端点/model 不吃哪些预测约束字段」的记忆。
// 只看兼容性，不含任何用户数据；命中后下次预测直接按降级形状发。
type predictCapabilities struct {
	noThinking   bool
	noToolChoice bool
}

// predictCapsLimit 是兼容记忆的容量上限：键里带策略签名后会有多份，避免无限增长。
const predictCapsLimit = 256

func (t *Transport) predictCapsOf(key string) predictCapabilities {
	if value, ok := t.predictCaps.Load(key); ok {
		if caps, ok := value.(predictCapabilities); ok {
			return caps
		}
	}
	return predictCapabilities{}
}

// rememberPredictCaps 写入/合并兼容记忆：降级标记只从 false 变 true，合并写入保证
// 在途旧请求回写不会把已学到的降级标记清掉；容量超限时淘汰一个已有键。
func (t *Transport) rememberPredictCaps(key string, caps predictCapabilities) {
	if existing, ok := t.predictCaps.Load(key); ok {
		if old, ok := existing.(predictCapabilities); ok {
			caps.noThinking = caps.noThinking || old.noThinking
			caps.noToolChoice = caps.noToolChoice || old.noToolChoice
		}
	} else {
		count := 0
		victim := ""
		t.predictCaps.Range(func(rawKey, _ any) bool {
			count++
			if victim == "" {
				if ks, ok := rawKey.(string); ok && ks != key {
					victim = ks
				}
			}
			return count <= predictCapsLimit
		})
		if count > predictCapsLimit && victim != "" {
			t.predictCaps.Delete(victim)
		}
	}
	t.predictCaps.Store(key, caps)
}

// predictCapKey 是预测兼容缓存的键：在限流键（rateKey，保持不变）之外再加协议、目录版本、
// revision、实际动作与参数值，避免旧策略的 400 污染新策略；降级状态本身不参与键，
// 保证同一策略下一条请求能命中上次学到的降级形状。
func predictCapKey(cfg Config) string {
	fresh := cfg
	fresh.noThinkingParam = false
	fresh.noToolChoice = false
	policy := "v1"
	if fresh.CatalogControl != nil {
		policy = fmt.Sprintf("v%d/r%d/%s", fresh.CatalogControl.Version, fresh.CatalogControl.Revision, ProviderName(fresh))
	}
	actionSig := "invalid"
	if action, err := predictThinkingAction(fresh, ProviderOf(fresh)); err == nil {
		actionSig = action.signature()
	}
	return rateKey(cfg) + "|" + ProviderName(cfg) + "|" + policy + "|" + actionSig
}

// streamPredict 执行一次预测发送。调用方负责总期限（PredictTimeout）与事件落点。
func (t *Transport) streamPredict(ctx context.Context, cancel context.CancelCauseFunc, id string, cfg Config, messages []Message, tools []ToolDef, emit Emitter) error {
	// 来源/辅助模型启用了思考也照发：预测请求一律关思考（见 PredictConfig）。
	cfg = PredictConfig(cfg)
	// 预测不统计流式 usage（省一次参数兼容面）。**关思考**照发：建议只要一句正文，
	// 思考链会把小预算烧光（实测 sensenova-6.8-flash 默认思考 → finish_reason=length、
	// 正文为空）。方言由 predictThinkingOffFields 给出；网关不认时下面摘掉重发一次。
	cfg.noStreamUsage = true
	// 同一端点/model + 同一策略已经撞过 400 的约束直接按降级形状发（省掉每条建议一次白撞）。
	// 键含协议、目录版本/revision、动作与参数值：旧策略的降级不污染新策略；普通请求不读这张表。
	capKey := predictCapKey(cfg)
	caps := t.predictCapsOf(capKey)
	if caps.noThinking {
		cfg.noThinkingParam = true
	}
	if caps.noToolChoice {
		cfg.noToolChoice = true
	}
	action, err := predictThinkingAction(cfg, ProviderOf(cfg))
	if err != nil {
		return err
	}
	req, err := t.buildChatRequest(ctx, cfg, messages, tools)
	if err != nil {
		return err
	}
	client, err := NewHTTPClient(cfg)
	if err != nil {
		return err
	}
	// 不跟随重定向：3xx 直接按失败结束，避免把预测发到未知端点。
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	defer client.CloseIdleConnections()

	if !aiRateLimiter.tryAcquirePredict(rateKey(cfg), cfg.RPMLimit) {
		return errPredictNoSlot
	}
	defer aiRateLimiter.releasePredict(rateKey(cfg))

	// 兼容降级（不是重试）：网关不认某个约束字段时摘掉它重发，各最多一次——
	//  ① 思考动作（仅本次确实发了动作且 4xx 明确点名相应字段；omit 不再触发）
	//  ② tool_choice（实测某网关只接受 "auto"，`none` 直接 400）
	// 用的是「兼容降级」而不是 429/5xx 的重试预算；任意顺序总计最多 3 次 HTTP，
	// 两条都试过仍失败才如实报错（预测失败只影响这条建议，主对话与用户输入都不受影响）。
	var resp *http.Response
	var metrics func(*http.Response) wireMetrics
	for attempt := 0; ; attempt++ {
		if attempt >= 3 {
			return errors.New("预测请求兼容降级次数超限")
		}
		req, metrics = traceHTTP(req)
		resp, err = client.Do(req)
		if err != nil {
			return err
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			break
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, aiErrorBodyLimit))
		resp.Body.Close()
		detail := aiStatusErrorBodyText(resp.StatusCode, body)
		switch {
		case !cfg.noThinkingParam && predictRejectsThinkingAction(resp.StatusCode, body, action):
			cfg.noThinkingParam = true
			caps.noThinking = true
			t.rememberPredictCaps(capKey, caps)
			t.logf("warn", "预测请求：网关不接受关思考字段，已去掉后重发一次：%s", detail)
		case !cfg.noToolChoice && predictRejectsToolChoice(resp.StatusCode, body):
			cfg.noToolChoice = true
			caps.noToolChoice = true
			t.rememberPredictCaps(capKey, caps)
			t.logf("warn", "预测请求：网关不接受 tool_choice=none，已去掉该字段后重发一次：%s", detail)
		default:
			return errors.New(detail)
		}
		if action, err = predictThinkingAction(cfg, ProviderOf(cfg)); err != nil {
			return err
		}
		req, err = t.buildChatRequest(ctx, cfg, messages, tools)
		if err != nil {
			return err
		}
	}
	defer resp.Body.Close()
	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	if contentType != "" && !strings.Contains(contentType, "text/event-stream") && !strings.Contains(contentType, "text/plain") {
		return fmt.Errorf("网关未返回 SSE 流（Content-Type: %s）", resp.Header.Get("Content-Type"))
	}

	batcher := newAIChunkBatcher(id, emit)
	defer batcher.flushNow()
	toolSeen := false
	wrapped := func(event string, payload any) {
		if toolSeen && (event == EventDone || event == EventError) {
			return
		}
		switch event {
		case EventToolCall:
			// 约束成功时服务端不该输出工具调用；出现即说明端点忽略 tool_choice。
			// 整条建议不可信：取消流、不发 done，交给上层按错误收尾。
			toolSeen = true
			cancel(errPredictToolCall)
		case EventThink:
			// 预测断言的是一句正文，思考链没有被采纳的用途，转成正文会污染建议；
			// 只累积正文，思考块丢弃。
			return
		case EventChunk:
			if p, ok := payload.(ChunkPayload); ok {
				batcher.add(event, p.Delta)
				return
			}
			batcher.send(event, payload)
		case EventDone:
			batcher.flushNow()
			if p, ok := payload.(DonePayload); ok {
				p.StatusCode = resp.StatusCode
				m := metrics(resp)
				p.Transport, p.ConnectionReuse, p.SentBytes = m.transport, m.reuse, m.bytes
				payload = p
			}
			batcher.send(event, payload)
		default:
			batcher.send(event, payload)
		}
	}

	var streamErr error
	switch ProviderOf(cfg) {
	case ProviderAnthropic:
		streamErr = streamAnthropicSSE(resp.Body, id, wrapped, func() {})
	case ProviderResponses:
		streamErr = streamResponsesSSE(resp.Body, id, wrapped, func() {})
	default:
		streamErr = streamOpenAISSE(resp.Body, id, wrapped, func() {})
	}
	if toolSeen {
		return errPredictToolCall
	}
	return aiStreamErrorText(streamErr)
}
