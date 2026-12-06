package aitransport

// predict.go：「预测下一句」（主动推荐）请求的准入、约束与单次发送。
//
// 与普通请求的三点差异，全部收在本文件里：
//  1. 能力登记：只对已核验的端点 + 协议组合放行（官方三端点与本机回环）。
//     未登记的网关即使协议同名也不猜——工具开关、缓存语义、补丁行为都可能不同。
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
	"net"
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
	"reasoning":             true,
	"reasoning_effort":      true,
	"store":                 true,
	"cache_control":         true,
}

// hostOnly 去掉端口，只留主机名（BaseHost 返回的是 url.Host，可能带端口）。
func hostOnly(raw string) string {
	raw = strings.TrimSpace(raw)
	if host, _, err := net.SplitHostPort(raw); err == nil {
		return host
	}
	return raw
}

// isLoopbackHost：本机端点（localhost / 127.0.0.0/8 / ::1）。
// 本机模型与开发 mock 不产生云端计费与提示词缓存写入，按已登记处理；它同时是
// Go 单测使用 httptest 的唯一入口（测试不可能真的打官方端点）。
func isLoopbackHost(host string) bool {
	host = strings.ToLower(strings.Trim(hostOnly(host), "[]"))
	if host == "localhost" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// CheckPredictSupported 判定「这个来源组合能不能发预测请求」，并给出人话原因。
// 绑定层在起请求前先调一次（失败直接结束，不发 HTTP）；buildChatRequest 再调一次
// 作为最终准入（防止调用方绕过）。
//
// 首批登记（docs/finished-plans/ai-next-suggestion.md §4.2）：
//   - Anthropic Messages：api.anthropic.com
//   - OpenAI Chat Completions / Responses：api.openai.com
//   - DeepSeek Chat Completions：api.deepseek.com
//   - 本机回环（localhost / 127.0.0.1 / ::1）
//
// 其他兼容网关、插件 provider 一律跳过：只匹配协议名不足以判定兼容。
func CheckPredictSupported(cfg Config) error {
	if !cfg.PredictNext {
		return nil
	}
	// 思考配置会让 96 token 的预算失去意义（思考链先吃掉预算，正文为空或截断），
	// 而首版又要求沿用来源的思考配置与历史——两者无法同时满足，直接跳过。
	if cfg.Thinking || strings.TrimSpace(cfg.ReasoningEffort) != "" {
		return errors.New("来源启用了思考，预测的小输出预算不可用")
	}
	host := strings.ToLower(hostOnly(BaseHost(cfg.BaseURL)))
	if isLoopbackHost(host) {
		return nil
	}
	switch ProviderOf(cfg) {
	case ProviderAnthropic:
		if host == "api.anthropic.com" {
			return nil
		}
	case ProviderResponses:
		if host == "api.openai.com" {
			return nil
		}
	default:
		if host == "api.openai.com" || host == "api.deepseek.com" {
			return nil
		}
	}
	return fmt.Errorf("端点 %s 未登记预测能力", host)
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

// predictFinalize 在 ExtraBody 补丁之后、序列化之前落下预测约束，并回读校验。
// 顺序不能反：先打补丁再落约束，补丁就无法覆盖工具开关、输出预算与缓存策略。
func predictFinalize(payload map[string]any, provider ProviderKind, tools []ToolDef, patch map[string]any) error {
	if issue := predictPatchIssue(patch); issue != "" {
		return fmt.Errorf("插件补丁改写了预测不可变字段：%s", issue)
	}
	if len(tools) > 0 {
		if provider == ProviderAnthropic {
			payload["tool_choice"] = map[string]any{"type": "none"}
		} else {
			payload["tool_choice"] = "none"
		}
	} else {
		// 无工具定义时不下发该字段：部分端点把「没有 tools 却给 tool_choice」当参数错误。
		delete(payload, "tool_choice")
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
	return validatePredictPayload(payload, provider, tools)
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
func validatePredictPayload(payload map[string]any, provider ProviderKind, tools []ToolDef) error {
	if stream, ok := payload["stream"].(bool); !ok || !stream {
		return errors.New("预测请求必须流式")
	}
	limitKey := "max_tokens"
	if provider == ProviderResponses {
		limitKey = "max_output_tokens"
	}
	if limit, ok := predictBudget(payload[limitKey]); !ok || limit != PredictMaxTokens {
		return fmt.Errorf("预测输出预算必须为 %d", PredictMaxTokens)
	}
	if len(tools) > 0 {
		if provider == ProviderAnthropic {
			choice, ok := payload["tool_choice"].(map[string]any)
			if !ok || choice["type"] != "none" {
				return errors.New("预测请求必须禁用工具（tool_choice=none）")
			}
		} else if payload["tool_choice"] != "none" {
			return errors.New("预测请求必须禁用工具（tool_choice=none）")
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

// streamPredict 执行一次预测发送。调用方负责总期限（PredictTimeout）与事件落点。
func (t *Transport) streamPredict(ctx context.Context, cancel context.CancelCauseFunc, id string, cfg Config, messages []Message, tools []ToolDef, emit Emitter) error {
	if err := CheckPredictSupported(cfg); err != nil {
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

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, aiErrorBodyLimit))
		return errors.New(aiStatusErrorBodyText(resp.StatusCode, body))
	}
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
