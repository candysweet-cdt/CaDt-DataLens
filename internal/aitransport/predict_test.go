// predict_test.go：预测下一句的准入、最终请求约束与单次发送。
// 锁住四件事：三协议的请求体（工具开关 / 小预算 / 缓存断点）、自然终态标记、
// 一次发送（不重试、不冻结、不跟随重定向）、限流留名额。
package aitransport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func runPredictForTest(cfg Config, messages []Message, tools []ToolDef) ([]aiEventRecord, error) {
	cfg.PredictNext = true
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(context.Canceled)
	var events []aiEventRecord
	emit := func(name string, payload any) {
		events = append(events, aiEventRecord{Name: name, Payload: payload})
	}
	err := testTransport().StreamResponse(ctx, cancel, PredictIDPrefix+"test-1", cfg, messages, tools, emit, 0)
	return events, err
}

func predictMessages() []Message {
	return []Message{
		{Role: "system", Content: "系统守则"},
		{Role: "user", Content: "帮我看下这个函数"},
		{Role: "assistant", Content: "它少了一个返回值"},
		{Role: "user", Content: "接下来我该做什么？"},
	}
}

func predictTools() []ToolDef {
	return []ToolDef{{Name: "read_file"}, {Name: "web_fetch"}}
}

func lastDone(t *testing.T, events []aiEventRecord) DonePayload {
	t.Helper()
	dones := aiEventsNamed(events, EventDone)
	if len(dones) != 1 {
		t.Fatalf("done 事件数 = %d，期望 1", len(dones))
	}
	payload, ok := dones[0].(DonePayload)
	if !ok {
		t.Fatalf("done 载荷类型 %T", dones[0])
	}
	return payload
}

// Chat Completions：工具定义原顺序保留、tool_choice=none、小预算、自然结束。
func TestPredictOpenAIChatBodyAndNaturalEnd(t *testing.T) {
	resetRateLimiter()
	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Errorf("解析请求体失败：%v", err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "建议先"}, "finish_reason": nil,
		}}})
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "gpt-test", MaxTokens: 4096, Proxy: "direct"}
	events, err := runPredictForTest(cfg, predictMessages(), predictTools())
	if err != nil {
		t.Fatalf("预测请求失败：%v", err)
	}
	if captured["tool_choice"] != "none" {
		t.Fatalf("tool_choice = %v，期望 none", captured["tool_choice"])
	}
	if got, _ := captured["max_tokens"].(float64); int(got) != PredictMaxTokens {
		t.Fatalf("max_tokens = %v，期望 %d", captured["max_tokens"], PredictMaxTokens)
	}
	if captured["stream"] != true {
		t.Fatal("预测请求必须流式")
	}
	defs, _ := captured["tools"].([]any)
	if len(defs) != 2 {
		t.Fatalf("工具定义数 = %d，期望 2（顺序保留）", len(defs))
	}
	first, _ := defs[0].(map[string]any)
	fn, _ := first["function"].(map[string]any)
	if fn["name"] != "read_file" {
		t.Fatalf("工具顺序被改写：%v", fn["name"])
	}
	if got := aiJoinedDelta(events, EventChunk); got != "建议先补上返回值" {
		t.Fatalf("正文 = %q", got)
	}
	done := lastDone(t, events)
	if !done.NaturalEnd {
		t.Fatal("正常 stop + 有正文应标记自然结束")
	}
	if done.Transport != "http" || done.ConnectionReuse != "new" || done.SentBytes <= 0 {
		t.Fatalf("预测请求必须记录独立 HTTP 连接和请求体大小：%+v", done)
	}
	if done.StatusCode != http.StatusOK {
		t.Fatalf("statusCode = %d", done.StatusCode)
	}
}

// 关思考：预测请求必须带 reasoning_effort=none（OpenAI 兼容），模型方言（GLM/Qwen）一并带上。
// 实测 sensenova-6.8-flash 默认思考，不关就会把预算烧在 reasoning 上（finish_reason=length、正文空）。
func TestPredictDisablesThinking(t *testing.T) {
	resetRateLimiter()
	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&captured)
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cases := []struct {
		model    string
		extraKey string
		extraVal any
	}{
		{model: "sensenova-6.8-flash"},
		{model: "glm-5.3", extraKey: "thinking", extraVal: map[string]any{"type": "disabled"}},
		{model: "qwen3-max", extraKey: "enable_thinking", extraVal: false},
	}
	for _, c := range cases {
		captured = nil
		cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: c.model, Proxy: "direct"}
		if _, err := runPredictForTest(cfg, predictMessages(), nil); err != nil {
			t.Fatalf("%s 预测失败：%v", c.model, err)
		}
		if captured["reasoning_effort"] != "none" {
			t.Fatalf("%s：reasoning_effort = %v，期望 none", c.model, captured["reasoning_effort"])
		}
		if c.extraKey != "" {
			if fmt.Sprint(captured[c.extraKey]) != fmt.Sprint(c.extraVal) {
				t.Fatalf("%s：%s = %v，期望 %v", c.model, c.extraKey, captured[c.extraKey], c.extraVal)
			}
		}
	}
}

// 网关不认关思考字段（400 点名 reasoning / thinking）：摘掉后重发一次，仍然拿到建议。
func TestPredictThinkingOffDowngrade(t *testing.T) {
	resetRateLimiter()
	var bodies []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		if _, has := body["reasoning_effort"]; has {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprint(w, `{"error":{"message":"Unknown parameter: reasoning_effort"}}`)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "sensenova-6.8-flash", Proxy: "direct"}
	events, err := runPredictForTest(cfg, predictMessages(), nil)
	if err != nil {
		t.Fatalf("降级后应成功：%v", err)
	}
	if len(bodies) != 2 {
		t.Fatalf("请求次数 = %d，期望 2（一次被拒 + 一次降级重发）", len(bodies))
	}
	if _, has := bodies[1]["reasoning_effort"]; has {
		t.Fatal("降级后的请求不该再带 reasoning_effort")
	}
	if got := aiJoinedDelta(events, EventChunk); got != "补上返回值" {
		t.Fatalf("正文 = %q", got)
	}
}

// Responses 协议用 reasoning.effort=none；Anthropic 不下发 thinking 即不思考。
func TestPredictThinkingOffOtherProviders(t *testing.T) {
	resetRateLimiter()
	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&captured)
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"type": "response.output_text.delta", "delta": "补上返回值"})
		writeSSEJSON(w, map[string]any{"type": "response.completed", "response": map[string]any{"status": "completed"}})
	}))
	defer server.Close()

	cfg := Config{Provider: "responses", BaseURL: server.URL + "/v1", Model: "gpt-test", Proxy: "direct"}
	if _, err := runPredictForTest(cfg, predictMessages(), nil); err != nil {
		t.Fatalf("Responses 预测失败：%v", err)
	}
	reasoning, ok := captured["reasoning"].(map[string]any)
	if !ok || reasoning["effort"] != "none" {
		t.Fatalf("reasoning = %v，期望 {effort: none}", captured["reasoning"])
	}

	captured = nil
	cfg = Config{Provider: "anthropic", BaseURL: server.URL + "/v1", Model: "claude-test", Proxy: "direct"}
	_, _ = runPredictForTest(cfg, predictMessages(), nil)
	if _, has := captured["thinking"]; has {
		t.Fatal("Anthropic 预测请求不该下发 thinking")
	}
}

// 网关只接受 tool_choice="auto"（实测某 OpenAI 兼容网关）：摘掉该字段重发一次，建议照给。
// 报错原文：only "auto" is supported for tool_choice. "none", "required", and named function
// choices are not currently supported
func TestPredictToolChoiceDowngrade(t *testing.T) {
	resetRateLimiter()
	var bodies []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		if _, has := body["tool_choice"]; has {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprint(w, `{"error":{"message":"Upstream request failed: [invalid_request_error] only \"auto\" is supported for tool_choice. \"none\", \"required\", and named function choices are not currently supported"}}`)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "gpt-test", Proxy: "direct"}
	events, err := runPredictForTest(cfg, predictMessages(), predictTools())
	if err != nil {
		t.Fatalf("降级后应成功：%v", err)
	}
	if len(bodies) != 2 {
		t.Fatalf("请求次数 = %d，期望 2（一次被拒 + 一次降级重发）", len(bodies))
	}
	if _, has := bodies[1]["tool_choice"]; has {
		t.Fatalf("降级后的请求不该再带 tool_choice：%v", bodies[1]["tool_choice"])
	}
	// 降级后连工具定义一起摘掉（留着 tools 等于把 tool_choice 交给服务端默认的 auto，
	// 模型真调工具时我们只能丢掉整条建议）。
	if _, has := bodies[1]["tools"]; has {
		t.Fatal("降级后的请求不该再带工具定义")
	}
	if got := aiJoinedDelta(events, EventChunk); got != "补上返回值" {
		t.Fatalf("正文 = %q", got)
	}
}

// 两次降级可以叠加：先被拒 tool_choice、再被拒关思考字段，最终仍要拿到建议。
func TestPredictTwoDowngradesStack(t *testing.T) {
	resetRateLimiter()
	var bodies []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		if _, has := body["tool_choice"]; has {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprint(w, `{"error":{"message":"only \"auto\" is supported for tool_choice"}}`)
			return
		}
		if _, has := body["reasoning_effort"]; has {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprint(w, `{"error":{"message":"Unknown parameter: reasoning_effort"}}`)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "跑一遍测试"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "gpt-test", Proxy: "direct"}
	events, err := runPredictForTest(cfg, predictMessages(), predictTools())
	if err != nil {
		t.Fatalf("两次降级后应成功：%v", err)
	}
	if len(bodies) != 3 {
		t.Fatalf("请求次数 = %d，期望 3", len(bodies))
	}
	last := bodies[2]
	if _, has := last["tool_choice"]; has {
		t.Fatal("最后一次不该带 tool_choice")
	}
	if _, has := last["reasoning_effort"]; has {
		t.Fatal("最后一次不该带 reasoning_effort")
	}
	if got := aiJoinedDelta(events, EventChunk); got != "跑一遍测试" {
		t.Fatalf("正文 = %q", got)
	}
}

// 记忆：撞过一次 400 的端点下一轮直接按降级形状发（不再每条建议白撞一次）。
func TestPredictDowngradeMemoized(t *testing.T) {
	resetRateLimiter()
	var bodies []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		if _, has := body["tool_choice"]; has {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprint(w, `{"error":{"message":"only \"auto\" is supported for tool_choice"}}`)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "好"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "gpt-test", Proxy: "direct"}
	// 同一个 Transport 实例跑两次：记忆挂在实例上（进程内一个引擎），不是包级状态。
	tr := New(Deps{})
	for i := 0; i < 2; i++ {
		ctx, cancel := context.WithCancelCause(context.Background())
		runCfg := cfg
		runCfg.PredictNext = true
		err := tr.StreamResponse(ctx, cancel, PredictIDPrefix+"memo-"+fmt.Sprint(i), runCfg, predictMessages(), predictTools(), func(string, any) {}, 0)
		cancel(context.Canceled)
		if err != nil {
			t.Fatalf("第 %d 次预测失败：%v", i+1, err)
		}
	}
	// 第 1 次：被拒 + 降级重发 = 2 个请求；第 2 次直接按降级形状发 = 1 个请求，共 3 个。
	if len(bodies) != 3 {
		t.Fatalf("请求次数 = %d，期望 3（第二次不该再白撞）", len(bodies))
	}
	if _, has := bodies[2]["tool_choice"]; has {
		t.Fatal("记忆生效后第二次预测不该再带 tool_choice")
	}
}

// 主请求的自然成功：NaturalEnd 与 SourceReusable 都要为 true（预测检查点的前提）。
func TestMainRequestDoneMarksNaturalAndReusable(t *testing.T) {
	resetRateLimiter()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "写完了"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
	events, err := runAIStreamForTest(cfg, predictMessages(), nil)
	if err != nil {
		t.Fatalf("主请求失败：%v", err)
	}
	done := lastDone(t, events)
	if !done.NaturalEnd || !done.SourceReusable {
		t.Fatalf("natural=%v reusable=%v，期望都为 true", done.NaturalEnd, done.SourceReusable)
	}
}

// Anthropic：所有层级缓存断点必须清空；tool_choice 用对象形态。
func TestPredictAnthropicStripsCacheControl(t *testing.T) {
	resetRateLimiter()
	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Errorf("解析请求体失败：%v", err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeAnthropicSSE(w, "message_start", map[string]any{"type": "message_start", "message": map[string]any{"usage": map[string]any{"input_tokens": 10}}})
		writeAnthropicSSE(w, "content_block_start", map[string]any{"type": "content_block_start", "index": 0, "content_block": map[string]any{"type": "text", "text": "建议"}})
		writeAnthropicSSE(w, "content_block_delta", map[string]any{"type": "content_block_delta", "index": 0, "delta": map[string]any{"type": "text_delta", "text": "补上返回值"}})
		writeAnthropicSSE(w, "message_delta", map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn"}, "usage": map[string]any{"output_tokens": 8}})
		writeAnthropicSSE(w, "message_stop", map[string]any{"type": "message_stop"})
	}))
	defer server.Close()

	cfg := Config{Provider: "anthropic", BaseURL: server.URL + "/v1", Model: "claude-test", MaxTokens: 4096, Proxy: "direct"}
	events, err := runPredictForTest(cfg, predictMessages(), predictTools())
	if err != nil {
		t.Fatalf("预测请求失败：%v", err)
	}
	if n := countCacheControl(captured); n != 0 {
		t.Fatalf("预测请求仍有 %d 个缓存断点", n)
	}
	choice, _ := captured["tool_choice"].(map[string]any)
	if choice["type"] != "none" {
		t.Fatalf("Anthropic tool_choice = %v", captured["tool_choice"])
	}
	if got, _ := captured["max_tokens"].(float64); int(got) != PredictMaxTokens {
		t.Fatalf("max_tokens = %v", captured["max_tokens"])
	}
	done := lastDone(t, events)
	if !done.NaturalEnd {
		t.Fatal("end_turn + 有正文应标记自然结束")
	}
}

// 工具 Schema 里恰好有名为 cache_control 的属性时不能被误删（缓存清理只作用于协议位置）。
func TestPredictCacheStripKeepsToolSchemaProperties(t *testing.T) {
	resetRateLimiter()
	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Errorf("解析请求体失败：%v", err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeAnthropicSSE(w, "content_block_start", map[string]any{"type": "content_block_start", "index": 0, "content_block": map[string]any{"type": "text", "text": "好"}})
		writeAnthropicSSE(w, "message_delta", map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn"}})
		writeAnthropicSSE(w, "message_stop", map[string]any{"type": "message_stop"})
	}))
	defer server.Close()

	tools := []ToolDef{{Name: "update_settings", Parameters: json.RawMessage(
		`{"type":"object","properties":{"cache_control":{"type":"string"}}}`)}}
	cfg := Config{Provider: "anthropic", BaseURL: server.URL + "/v1", Model: "claude-test", Proxy: "direct"}
	if _, err := runPredictForTest(cfg, predictMessages(), tools); err != nil {
		t.Fatalf("预测请求失败：%v", err)
	}
	defs, _ := captured["tools"].([]any)
	first, _ := defs[0].(map[string]any)
	schema, _ := first["input_schema"].(map[string]any)
	props, _ := schema["properties"].(map[string]any)
	if _, has := props["cache_control"]; !has {
		t.Fatal("工具 Schema 的 cache_control 属性被误删了")
	}
	if n := predictCacheControlCount(captured); n != 0 {
		t.Fatalf("协议位置不应有断点，实际 %d 个", n)
	}
}

// Responses：max_output_tokens 小预算、response.completed 才算自然结束。
func TestPredictResponsesNaturalEnd(t *testing.T) {
	resetRateLimiter()
	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Errorf("解析请求体失败：%v", err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"type": "response.output_text.delta", "delta": "建议先"})
		writeSSEJSON(w, map[string]any{"type": "response.output_text.delta", "delta": "补上返回值"})
		writeSSEJSON(w, map[string]any{"type": "response.completed", "response": map[string]any{"status": "completed", "usage": map[string]any{"input_tokens": 8, "output_tokens": 6}}})
	}))
	defer server.Close()

	cfg := Config{Provider: "responses", BaseURL: server.URL + "/v1", Model: "gpt-test", MaxTokens: 4096, Proxy: "direct"}
	events, err := runPredictForTest(cfg, predictMessages(), predictTools())
	if err != nil {
		t.Fatalf("预测请求失败：%v", err)
	}
	if got, _ := captured["max_output_tokens"].(float64); int(got) != PredictMaxTokens {
		t.Fatalf("max_output_tokens = %v", captured["max_output_tokens"])
	}
	if captured["tool_choice"] != "none" {
		t.Fatalf("tool_choice = %v", captured["tool_choice"])
	}
	if done := lastDone(t, events); !done.NaturalEnd {
		t.Fatal("response.completed 应标记自然结束")
	}
}

// 截断（只有 [DONE] 没有 finish_reason）不算自然结束。
func TestPredictTruncatedNotNatural(t *testing.T) {
	resetRateLimiter()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "半句"}, "finish_reason": nil,
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
	events, err := runPredictForTest(cfg, predictMessages(), nil)
	if err != nil {
		t.Fatalf("预测请求失败：%v", err)
	}
	if done := lastDone(t, events); done.NaturalEnd {
		t.Fatal("没有 finish_reason 的终止帧不能算自然结束")
	}
}

// 服务端仍返回工具调用：立即取消并整条丢弃。
func TestPredictToolCallDiscarded(t *testing.T) {
	resetRateLimiter()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"tool_calls": []any{map[string]any{
				"index": 0, "id": "call_1", "type": "function",
				"function": map[string]any{"name": "read_file", "arguments": `{"path":"a"}`},
			}}},
			"finish_reason": "tool_calls",
		}}})
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
	_, err := runPredictForTest(cfg, predictMessages(), predictTools())
	if !errors.Is(err, errPredictToolCall) {
		t.Fatalf("err = %v，期望 errPredictToolCall", err)
	}
}

// predictEffort：模型配置表档位决定预测档位——含 none → 关思考；不含 none → 最低档；
// 未知（无配置表 / 空表 / 全是未知值）→ 通用关思考。
func TestPredictEffortFromCatalog(t *testing.T) {
	// 档位来自前端 core/reasoning/levels.ts 的已知 id（none 最前，其余由低到高，无序也归一）。
	cases := []struct {
		name   string
		levels []string
		want   string
	}{
		{"未知（无配置表）", nil, "none"},
		{"未知（空表）", []string{}, "none"},
		{"允许关思考", []string{"none", "low", "high"}, "none"},
		{"不允许关思考取最低档", []string{"low", "high", "max"}, "low"},
		{"顺序打乱仍取最低档", []string{"max", "high"}, "high"},
		{"最低档为 medium", []string{"medium", "high", "xhigh"}, "medium"},
		{"忽略未知档位", []string{"ultra", "high", "bogus"}, "high"},
		{"全是未知档位按未知", []string{"ultra"}, "none"},
	}
	for _, c := range cases {
		if got := predictEffort(Config{ReasoningLevels: c.levels}); got != c.want {
			t.Fatalf("%s：predictEffort(%v) = %q，期望 %q", c.name, c.levels, got, c.want)
		}
	}
}

// 预测请求的思考档位跟随模型配置表（Config.ReasoningLevels）：不含 none 的模型（如
// deepseek-v4.1-flash = low/high/max）发最低档而不是不支持的 none；含 none 或未知仍走
// 关思考字段（含 GLM/Qwen 方言），且最低档时不许残留构建期加的关思考方言字段。
func TestPredictRequestEffortFollowsCatalog(t *testing.T) {
	cases := []struct {
		name        string
		model       string
		levels      []string
		wantEffort  string
		wantDialect string // 非空：关思考分支必须带该方言字段（值 false）
	}{
		{"deepseek-v4.1-flash 最低档 low", "deepseek-v4.1-flash", []string{"low", "high", "max"}, "low", ""},
		{"glm-5.3 最低档 low 且不带 thinking 方言", "glm-5.3", []string{"low", "high", "max"}, "low", ""},
		{"deepseek-v4-pro 最低档 high", "deepseek-v4-pro", []string{"high", "max"}, "high", ""},
		{"qwen3.8-max 允许关思考 → none + enable_thinking", "qwen3.8-max", []string{"none", "low", "medium", "xhigh"}, "none", "enable_thinking"},
		{"未知模型 → 通用关思考", "custom-model", nil, "none", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			resetRateLimiter()
			var captured map[string]any
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewDecoder(r.Body).Decode(&captured)
				w.Header().Set("Content-Type", "text/event-stream")
				writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
					"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
				}}})
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			}))
			defer server.Close()
			cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: c.model, MaxTokens: 4096, Proxy: "direct",
				ReasoningLevels: c.levels}
			if _, err := runPredictForTest(cfg, predictMessages(), nil); err != nil {
				t.Fatalf("预测失败：%v", err)
			}
			if got := captured["reasoning_effort"]; got != c.wantEffort {
				t.Fatalf("reasoning_effort = %v，期望 %s", got, c.wantEffort)
			}
			if c.wantDialect != "" {
				if got := fmt.Sprint(captured[c.wantDialect]); got != "false" {
					t.Fatalf("%s = %q，期望 false", c.wantDialect, got)
				}
				return
			}
			if key, _ := aiThinkingDisableParam(c.model); key != "" {
				if _, has := captured[key]; has {
					t.Fatalf("不该带关思考方言字段 %s：%v", key, captured[key])
				}
			}
		})
	}
}

// Responses 协议同规则：配置表无 none → reasoning.effort=最低档；含 none → reasoning.effort=none。
func TestPredictResponsesEffortFollowsCatalog(t *testing.T) {
	for _, c := range []struct {
		name   string
		levels []string
		want   string
	}{
		{"最低档 medium", []string{"medium", "high", "xhigh"}, "medium"},
		{"允许关思考", []string{"none", "low"}, "none"},
	} {
		t.Run(c.name, func(t *testing.T) {
			resetRateLimiter()
			var captured map[string]any
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewDecoder(r.Body).Decode(&captured)
				w.Header().Set("Content-Type", "text/event-stream")
				writeSSEJSON(w, map[string]any{"type": "response.output_text.delta", "delta": "补上返回值"})
				writeSSEJSON(w, map[string]any{"type": "response.completed", "response": map[string]any{"status": "completed"}})
			}))
			defer server.Close()
			cfg := Config{Provider: "responses", BaseURL: server.URL + "/v1", Model: "gpt-5.2-pro", Proxy: "direct", ReasoningLevels: c.levels}
			if _, err := runPredictForTest(cfg, predictMessages(), nil); err != nil {
				t.Fatalf("Responses 预测失败：%v", err)
			}
			reasoning, ok := captured["reasoning"].(map[string]any)
			if !ok || reasoning["effort"] != c.want {
				t.Fatalf("reasoning = %v，期望 {effort: %s}", captured["reasoning"], c.want)
			}
		})
	}
}

// PredictConfig 清空思考偏好字段（含自定义推理映射）：来源/辅助模型开了思考档位也照样能预测，
// 主请求的思考配置保持原样（值传递、不改调用方）。模型配置表的能力信息保留：ReasoningLevels
// （档位表）与 ThinkingOff（显式关闭片段，预测据此按配置关思考）；走 effort=none 通道或
// Responses 协议时清掉 ThinkingOff，免得构建期与 effort 通道打架。
func TestPredictConfigClearsThinking(t *testing.T) {
	cfg := Config{Provider: "openai", BaseURL: "https://gateway.example.com/v1", Model: "glm-5.3",
		MaxTokens: 4096, Thinking: true, ThinkingBudget: 8000, ReasoningEffort: "high",
		ReasoningBody:   map[string]any{"enable_thinking": true},
		ThinkingOff:     map[string]any{"thinking": map[string]any{"type": "disabled"}},
		ReasoningLevels: []string{"low", "high", "max"}}
	got := PredictConfig(cfg)
	if got.Thinking || got.ThinkingBudget != 0 || got.ReasoningEffort != "" || got.ReasoningBody != nil || got.noThinkingParam {
		t.Fatalf("PredictConfig 未清空思考偏好：thinking=%v budget=%d effort=%q body=%v noThinking=%v",
			got.Thinking, got.ThinkingBudget, got.ReasoningEffort, got.ReasoningBody, got.noThinkingParam)
	}
	if len(got.ReasoningLevels) != len(cfg.ReasoningLevels) {
		t.Fatalf("PredictConfig 应保留 ReasoningLevels（决定预测档位）：%v", got.ReasoningLevels)
	}
	if len(got.ThinkingOff) != 1 {
		t.Fatalf("档位表不含 none 时应保留 ThinkingOff（配置表显式关闭片段）：%v", got.ThinkingOff)
	}
	if got.Model != cfg.Model || got.MaxTokens != cfg.MaxTokens || got.Provider != cfg.Provider || got.BaseURL != cfg.BaseURL {
		t.Fatalf("PredictConfig 改坏了非思考字段：%+v", got)
	}
	if !cfg.Thinking || len(cfg.ReasoningBody) == 0 {
		t.Fatal("PredictConfig 不应就地改写调用方的 cfg")
	}
	// 档位表明确含 none → 走 effort=none 通道，清掉并存的方言片段；Responses 同理。
	noneLevels := PredictConfig(Config{Provider: "openai", Model: "m", ThinkingOff: cfg.ThinkingOff, ReasoningLevels: []string{"none", "low"}})
	if noneLevels.ThinkingOff != nil {
		t.Fatalf("档位表含 none 时应清掉 ThinkingOff：%v", noneLevels.ThinkingOff)
	}
	responses := PredictConfig(Config{Provider: "responses", Model: "m", ThinkingOff: cfg.ThinkingOff})
	if responses.ThinkingOff != nil {
		t.Fatalf("Responses 不应保留 ThinkingOff：%v", responses.ThinkingOff)
	}
	// Anthropic 启用思考时预算必须大于 max_tokens；预测上限只有 512——清掉思考后校验才通过。
	anthropic := Config{Provider: "anthropic", BaseURL: "https://example.com/v1", Model: "claude-sonnet-4-5",
		MaxTokens: PredictMaxTokens, Thinking: true, ThinkingBudget: 8000}
	if err := ValidateConfig(PredictConfig(anthropic)); err != nil {
		t.Fatalf("清掉思考后 Anthropic 预测配置应通过校验：%v", err)
	}
}

// 模型配置声明可关（Config.ThinkingOff，如 DeepSeek OpenAI 格式 thinking.type=disabled、
// Anthropic 兼容端点、Qwen enable_thinking=false）：预测按关闭片段关思考，不能忽略配置去强开最低档。
func TestPredictExplicitOffFollowsCatalog(t *testing.T) {
	t.Run("OpenAI 格式：thinking.type=disabled，不叠加强度", func(t *testing.T) {
		resetRateLimiter()
		var captured map[string]any
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewDecoder(r.Body).Decode(&captured)
			w.Header().Set("Content-Type", "text/event-stream")
			writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
				"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
			}}})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		}))
		defer server.Close()
		cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash", MaxTokens: 4096, Proxy: "direct",
			ReasoningLevels: []string{"low", "high", "max"},
			ThinkingOff:     map[string]any{"thinking": map[string]any{"type": "disabled"}}}
		if _, err := runPredictForTest(cfg, predictMessages(), nil); err != nil {
			t.Fatalf("预测失败：%v", err)
		}
		if got := fmt.Sprint(captured["thinking"]); got != fmt.Sprint(map[string]any{"type": "disabled"}) {
			t.Fatalf("thinking = %s，期望显式关闭片段", got)
		}
		if _, has := captured["reasoning_effort"]; has {
			t.Fatalf("显式关闭时不得叠加强度：%v", captured["reasoning_effort"])
		}
	})

	t.Run("Anthropic 兼容端点：thinking.type=disabled", func(t *testing.T) {
		resetRateLimiter()
		var captured map[string]any
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewDecoder(r.Body).Decode(&captured)
			w.Header().Set("Content-Type", "text/event-stream")
			writeAnthropicSSE(w, "content_block_delta", map[string]any{"type": "content_block_delta", "index": 0, "delta": map[string]any{"type": "text_delta", "text": "补上返回值"}})
			writeAnthropicSSE(w, "message_delta", map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn"}})
			writeAnthropicSSE(w, "message_stop", map[string]any{"type": "message_stop"})
		}))
		defer server.Close()
		cfg := Config{Provider: "anthropic", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash", MaxTokens: 4096, Proxy: "direct",
			ThinkingOff: map[string]any{"thinking": map[string]any{"type": "disabled"}}}
		if _, err := runPredictForTest(cfg, predictMessages(), nil); err != nil {
			t.Fatalf("Anthropic 预测失败：%v", err)
		}
		if got := fmt.Sprint(captured["thinking"]); got != fmt.Sprint(map[string]any{"type": "disabled"}) {
			t.Fatalf("thinking = %s，期望显式关闭片段", got)
		}
	})

	t.Run("网关拒收关闭字段 → 降级重发不带思考字段", func(t *testing.T) {
		resetRateLimiter()
		var bodies []map[string]any
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			bodies = append(bodies, body)
			if _, has := body["thinking"]; has {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprint(w, `{"error":{"message":"thinking is not supported"}}`)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
				"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
			}}})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		}))
		defer server.Close()
		cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash", Proxy: "direct",
			ReasoningLevels: []string{"low", "high", "max"},
			ThinkingOff:     map[string]any{"thinking": map[string]any{"type": "disabled"}}}
		events, err := runPredictForTest(cfg, predictMessages(), nil)
		if err != nil {
			t.Fatalf("降级后应成功：%v", err)
		}
		if len(bodies) != 2 {
			t.Fatalf("请求次数 = %d，期望 2（一次被拒 + 一次降级重发）", len(bodies))
		}
		if _, has := bodies[1]["thinking"]; has {
			t.Fatalf("降级后的请求不该再带关闭字段：%v", bodies[1]["thinking"])
		}
		if _, has := bodies[1]["reasoning_effort"]; has {
			t.Fatalf("降级后的请求不该带 reasoning_effort：%v", bodies[1]["reasoning_effort"])
		}
		if got := aiJoinedDelta(events, EventChunk); got != "补上返回值" {
			t.Fatalf("正文 = %q", got)
		}
	})
}

// 来源启用了思考不再跳过：预测请求照发，且请求体按关思考形状（自定义推理映射不进入预测，
// reasoning_effort=none 与模型方言字段覆盖）。
func TestPredictThinkingSourceStillSends(t *testing.T) {
	resetRateLimiter()
	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Errorf("解析请求体失败：%v", err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "glm-5.3", MaxTokens: 4096, Proxy: "direct",
		Thinking: true, ThinkingBudget: 8000, ReasoningEffort: "high",
		ReasoningBody: map[string]any{"enable_thinking": true, "thinking": map[string]any{"type": "enabled"}}}
	events, err := runPredictForTest(cfg, predictMessages(), nil)
	if err != nil {
		t.Fatalf("启用了思考的来源仍应发预测：%v", err)
	}
	if captured["reasoning_effort"] != "none" {
		t.Fatalf("reasoning_effort = %v，期望 none", captured["reasoning_effort"])
	}
	if _, has := captured["enable_thinking"]; has {
		t.Fatalf("来源自定义推理映射不该进入预测请求：%v", captured["enable_thinking"])
	}
	if got := fmt.Sprint(captured["thinking"]); got != fmt.Sprint(map[string]any{"type": "disabled"}) {
		t.Fatalf("thinking = %s，期望方言关思考字段", got)
	}
	if got, _ := captured["max_tokens"].(float64); int(got) != PredictMaxTokens {
		t.Fatalf("max_tokens = %v，期望 %d", captured["max_tokens"], PredictMaxTokens)
	}
	if got := aiJoinedDelta(events, EventChunk); got != "补上返回值" {
		t.Fatalf("正文 = %q", got)
	}
}

// Anthropic 来源启用思考：预测请求不得带 thinking（固定预算会被 512 上限 400），
// 历史里的 thinking 块也按关闭思考的方式省略。
func TestPredictThinkingSourceAnthropicStripsThinking(t *testing.T) {
	resetRateLimiter()
	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Errorf("解析请求体失败：%v", err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeAnthropicSSE(w, "content_block_delta", map[string]any{"type": "content_block_delta", "index": 0, "delta": map[string]any{"type": "text_delta", "text": "补上返回值"}})
		writeAnthropicSSE(w, "message_delta", map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn"}})
		writeAnthropicSSE(w, "message_stop", map[string]any{"type": "message_stop"})
	}))
	defer server.Close()

	messages := predictMessages()
	messages[2].Thinking = "想了想"
	messages[2].ThinkingSignature = "sig"
	cfg := Config{Provider: "anthropic", BaseURL: server.URL + "/v1", Model: "claude-sonnet-4-5", MaxTokens: 4096, Proxy: "direct",
		Thinking: true, ThinkingBudget: 8000}
	if _, err := runPredictForTest(cfg, messages, nil); err != nil {
		t.Fatalf("Anthropic 启用了思考的来源仍应发预测：%v", err)
	}
	if _, has := captured["thinking"]; has {
		t.Fatal("Anthropic 预测请求不该下发 thinking")
	}
	if got, _ := captured["max_tokens"].(float64); int(got) != PredictMaxTokens {
		t.Fatalf("max_tokens = %v，期望 %d", captured["max_tokens"], PredictMaxTokens)
	}
	raw, _ := json.Marshal(captured["messages"])
	if strings.Contains(string(raw), `"type":"thinking"`) {
		t.Fatalf("历史 thinking 块不该进入预测请求：%s", raw)
	}
}

// 插件补丁改写受保护字段：整次预测拒绝，请求数为 0。
func TestPredictProtectedPatchRejected(t *testing.T) {
	resetRateLimiter()
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct",
		ExtraBody: map[string]any{"messages": []any{}}}
	_, err := runPredictForTest(cfg, predictMessages(), predictTools())
	if err == nil || !strings.Contains(err.Error(), "不可变字段") {
		t.Fatalf("err = %v，期望补丁拒绝", err)
	}
	if atomic.LoadInt32(&hits) != 0 {
		t.Fatalf("被拒绝的预测仍发出了 %d 个请求", hits)
	}
}

// 一次发送：5xx 不重试，也不回灌冻结。
func TestPredictSingleShotNoRetry(t *testing.T) {
	resetRateLimiter()
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
	events, err := runPredictForTest(cfg, predictMessages(), nil)
	if err == nil {
		t.Fatal("500 应返回错误")
	}
	if len(events) != 0 {
		t.Fatalf("预测失败不该发事件，实际 %d 条", len(events))
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("请求次数 = %d，期望 1（不重试）", got)
	}
	gate := aiRateLimiter.gates[rateKey(cfg)]
	if gate == nil || !gate.frozenUntil.IsZero() {
		t.Fatal("预测的 429/5xx 不该回灌共享冻结")
	}
	if gate != nil && gate.predictInFlight {
		t.Fatal("终态必须释放在途标记")
	}
}

// 限流准入：同键只允许一次预测，且必须给普通请求留一个名额。
func TestPredictRateLimitReservesSlot(t *testing.T) {
	resetRateLimiter()
	key := "https://api.test|m"
	if _, ok, _ := aiRateLimiter.tryAcquire(key, 2); !ok {
		t.Fatal("预置普通请求应放行")
	}
	if aiRateLimiter.tryAcquirePredict(key, 2) {
		t.Fatal("只剩一个名额时预测必须让路")
	}
	resetRateLimiter()
	if !aiRateLimiter.tryAcquirePredict(key, 2) {
		t.Fatal("空窗口应放行预测")
	}
	if aiRateLimiter.tryAcquirePredict(key, 2) {
		t.Fatal("同键只能有一个预测在途")
	}
	aiRateLimiter.releasePredict(key)
	if aiRateLimiter.tryAcquirePredict(key, 2) {
		t.Fatal("释放后窗口只剩一个名额，预测仍应让路")
	}
	// rpm=0（不限速）仍按「同键一个在途」约束。
	resetRateLimiter()
	if !aiRateLimiter.tryAcquirePredict(key, 0) {
		t.Fatal("不限速时应放行预测")
	}
	aiRateLimiter.releasePredict(key)
}

// 来源清洗/降级：done 载荷必须如实标记不可复用。
func TestPredictSourceReusableFalseOnFragile(t *testing.T) {
	resetRateLimiter()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "好"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct", PredictSourceFragile: true}
	events, err := runAIStreamForTest(cfg, predictMessages(), nil)
	if err != nil {
		t.Fatalf("主请求失败：%v", err)
	}
	if done := lastDone(t, events); done.SourceReusable {
		t.Fatal("来源被清洗过时不该标记可复用")
	}
	if done := lastDone(t, events); !done.NaturalEnd {
		t.Fatal("自然结束与来源可复用是两件事，前者仍应为 true")
	}
}
