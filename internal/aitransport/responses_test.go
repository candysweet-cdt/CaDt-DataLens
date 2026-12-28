package aitransport

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

func TestAIProviderOfResponses(t *testing.T) {
	for _, value := range []string{"responses", "openai-responses", " Responses "} {
		if got := ProviderOf(Config{Provider: value}); got != ProviderResponses {
			t.Fatalf("%q 未识别成 responses：%v", value, got)
		}
	}
	if ProviderName(Config{Provider: "responses"}) != "responses" {
		t.Fatal("ProviderName 未返回 responses")
	}
	if ProviderOf(Config{Provider: "anthropic"}) != ProviderAnthropic ||
		ProviderOf(Config{Provider: "openai"}) != ProviderOpenAI {
		t.Fatal("原有协议识别被破坏")
	}
}

func TestAIResponsesURL(t *testing.T) {
	cases := map[string]string{
		"https://api.openai.com/v1":           "https://api.openai.com/v1/responses",
		"https://api.openai.com/v1/responses": "https://api.openai.com/v1/responses",
		"https://x/v1/chat/completions":       "https://x/v1/responses",
	}
	for base, want := range cases {
		if got := aiResponsesURL(base, false); got != want {
			t.Fatalf("%s → %s，期望 %s", base, got, want)
		}
	}
}

func TestAIBuildResponsesBody(t *testing.T) {
	cfg := Config{Provider: "responses", Model: "gpt-5", MaxTokens: 512, Temperature: 0.4, ReasoningEffort: "high"}
	messages := []Message{
		{Role: "system", Content: "规则"},
		{Role: "user", Content: "hi"},
		{Role: "assistant", ToolCalls: []ToolCall{{Id: "c1", Name: "read", Arguments: `{"path":"a"}`}}},
		{Role: "tool", ToolCallId: "c1", Content: "文件内容"},
	}
	tools := []ToolDef{{Name: "read", Description: "读文件", Parameters: json.RawMessage(`{"type":"object"}`)}}
	body, err := aiBuildResponsesBody(cfg, messages, tools)
	if err != nil {
		t.Fatal(err)
	}
	if body["instructions"] != "规则" || body["model"] != "gpt-5" || body["stream"] != true ||
		body["max_output_tokens"] != 512 || body["temperature"] != 0.4 {
		t.Fatalf("基础字段不对：%v", body)
	}
	if effort, ok := body["reasoning"].(map[string]any); !ok || effort["effort"] != "high" {
		t.Fatalf("reasoning 未映射：%v", body["reasoning"])
	}
	input, ok := body["input"].([]any)
	if !ok || len(input) != 3 {
		t.Fatalf("input 数量不对：%v", body["input"])
	}
	call, ok := input[1].(map[string]any)
	if !ok || call["type"] != "function_call" || call["name"] != "read" || call["call_id"] != "c1" {
		t.Fatalf("function_call 映射不对：%v", input[1])
	}
	output, ok := input[2].(map[string]any)
	if !ok || output["type"] != "function_call_output" || output["call_id"] != "c1" || output["output"] != "文件内容" {
		t.Fatalf("function_call_output 映射不对：%v", input[2])
	}
	user, ok := input[0].(map[string]any)
	if !ok || user["role"] != "user" {
		t.Fatalf("user 消息映射不对：%v", input[0])
	}
	parts, ok := user["content"].([]any)
	if !ok || len(parts) != 1 {
		t.Fatalf("input_text 部件不对：%v", user["content"])
	}
	list, ok := body["tools"].([]any)
	if !ok || len(list) != 1 {
		t.Fatalf("tools 不对：%v", body["tools"])
	}
	tool, ok := list[0].(map[string]any)
	if !ok || tool["type"] != "function" || tool["name"] != "read" {
		t.Fatalf("Responses 工具必须是扁平的：%v", list[0])
	}
}

// 请求侧端到端：URL / Bearer / ExtraBody 补丁 / stream 强制。
func TestAIChatRequestResponses(t *testing.T) {
	cfg := Config{
		Provider: "responses", BaseURL: "https://api.openai.com/v1", APIKey: "k",
		Model: "gpt-5", MaxTokens: 8,
		ExtraBody: map[string]any{"tool_choice": "auto", "stream": false},
	}
	req, err := testTransport().buildChatRequest(context.Background(), cfg, []Message{{Role: "user", Content: "hi"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if req.URL.String() != "https://api.openai.com/v1/responses" {
		t.Fatalf("端点不对：%s", req.URL.String())
	}
	if req.Header.Get("Authorization") != "Bearer k" {
		t.Fatalf("鉴权头不对：%s", req.Header.Get("Authorization"))
	}
	raw, err := io.ReadAll(req.Body)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatal(err)
	}
	if payload["stream"] != true || payload["tool_choice"] != "auto" {
		t.Fatalf("补丁 / stream 护栏不对：%v", payload)
	}
	if _, ok := payload["input"]; !ok {
		t.Fatal("Responses 请求缺少 input")
	}
	if _, ok := payload["messages"]; ok {
		t.Fatal("Responses 请求不该带 chat/completions 的 messages")
	}
}

func TestStreamResponsesSSE(t *testing.T) {
	stream := strings.Join([]string{
		`event: response.reasoning_text.delta`,
		`data: {"type":"response.reasoning_text.delta","delta":"想一想"}`,
		`data: {"type":"response.output_text.delta","delta":"你好"}`,
		`data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"c1","name":"read","arguments":"{\"path\":\"a\"}"}}`,
		`data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15,"input_tokens_details":{"cached_tokens":3},"output_tokens_details":{"reasoning_tokens":2}}}}`,
		``,
	}, "\n")

	type event struct {
		name    string
		payload any
	}
	var events []event
	emit := func(name string, payload any) { events = append(events, event{name, payload}) }
	if err := streamResponsesSSE(strings.NewReader(stream), "id1", emit, func() {}); err != nil {
		t.Fatal(err)
	}
	var text, think string
	var toolName string
	var done *DonePayload
	for _, ev := range events {
		switch p := ev.payload.(type) {
		case ChunkPayload:
			if ev.name == EventChunk {
				text += p.Delta
			} else if ev.name == EventThink {
				think += p.Delta
			}
		case ToolCallPayload:
			toolName = p.Name
		case DonePayload:
			copy := p
			done = &copy
		}
	}
	if text != "你好" || think != "想一想" || toolName != "read" {
		t.Fatalf("事件归一不对：text=%q think=%q tool=%q", text, think, toolName)
	}
	if done == nil || done.FinishReason != "tool" || done.Usage == nil ||
		done.Usage.TotalTokens != 15 || done.Usage.CachedTokens != 3 || done.Usage.ReasoningTokens != 2 {
		t.Fatalf("done / usage 不对：%+v", done)
	}
}

func TestStreamResponsesSSEError(t *testing.T) {
	stream := "data: {\"type\":\"error\",\"error\":{\"message\":\"额度不足\"}}\n"
	err := streamResponsesSSE(strings.NewReader(stream), "id1", func(string, any) {}, func() {})
	if err == nil || !strings.Contains(err.Error(), "额度不足") {
		t.Fatalf("错误事件未上报：%v", err)
	}
}

func TestResponsesToolTerminals(t *testing.T) {
	const added = `{"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc1","status":"in_progress","call_id":"c1","name":"read","arguments":""}}`
	const args = `{"type":"response.function_call_arguments.done","item_id":"fc1","output_index":1,"arguments":"{}"}`
	const call = `{"type":"function_call","id":"fc1","call_id":"c1","name":"read","arguments":"{}"}`
	const item = `{"type":"response.output_item.done","output_index":1,"item":` + call + `}`
	const final = `{"type":"response.completed","response":{"output":[{"type":"reasoning"},` + call + `]}}`
	const completed = `{"type":"response.completed"}`
	for _, tc := range []struct {
		name    string
		frames  []string
		reason  string
		count   int
		wantErr string
	}{
		{"终帧独有", []string{final}, "tool", 1, ""},
		{"参数完成", []string{added, args, completed}, "tool", 1, ""},
		{"重复快照", []string{added, args, item, item, final}, "tool", 1, ""},
		{"并行同名", []string{item, strings.ReplaceAll(strings.ReplaceAll(item, "fc1", "fc2"), "c1", "c2"), completed}, "tool", 2, ""},
		{"兼容结束标记", []string{item, "[DONE]"}, "tool", 1, ""},
		{"超限", []string{item, `{"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}`}, "length", 0, ""},
		{"终帧状态超限", []string{item, `{"type":"response.completed","response":{"status":"incomplete"}}`}, "length", 0, ""},
		{"过滤", []string{item, `{"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"}}}`}, "", 0, "过滤"},
		{"仅开始", []string{added, completed}, "", 0, "不完整"},
		{"调用未完成", []string{strings.Replace(item, `"name"`, `"status":"incomplete","name"`, 1), completed}, "", 0, "不完整"},
		{"顶层错误", []string{item, `{"type":"error","message":"网关繁忙"}`}, "", 0, "网关繁忙"},
		{"意外断流", []string{item}, "", 0, "终止事件"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []ToolCallPayload
			var reason string
			stream := "data: " + strings.Join(tc.frames, "\ndata: ") + "\n"
			err := streamResponsesSSE(strings.NewReader(stream), "id", func(event string, p any) {
				switch event {
				case EventToolCall:
					if reason != "" {
						t.Fatal("工具晚于结束事件")
					}
					calls = append(calls, p.(ToolCallPayload))
				case EventDone:
					done := p.(DonePayload)
					if done.NaturalEnd || reason != "" {
						t.Fatalf("错误的终态 %+v", done)
					}
					reason = done.FinishReason
				}
			}, func() {})
			if (err != nil) != (tc.wantErr != "") || err != nil && !strings.Contains(err.Error(), tc.wantErr) || reason != tc.reason || len(calls) != tc.count {
				t.Fatalf("err=%v reason=%s calls=%+v", err, reason, calls)
			}
			for i, c := range calls {
				if c.Index != i || c.Name != "read" || c.ArgsDelta != "{}" || c.CallId != []string{"c1", "c2"}[i] {
					t.Fatalf("工具字段错误 %+v", c)
				}
			}
		})
	}
}

func TestResponsesFinalOutput(t *testing.T) {
	const text = `{"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"你好"}]}]}}`
	for _, tc := range []struct {
		frame, delta, want string
		natural            bool
	}{
		{`{"type":"response.output_text.done","text":"你好"}
data: {"type":"response.completed"}`, "", "你好", true},
		{`{"type":"response.output_text.done","text":"你好"}
data: {"type":"response.output_item.done","output_index":1,"item":{"type":"message","content":[{"type":"output_text","text":"世界"}]}}
data: {"type":"response.completed"}`, "你好", "你好世界", true},
		{text, "", "你好", true},
		{text, "你好", "你好", true},
		{`{"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"refusal","refusal":"拒答"}]}]}}`, "", "拒答", false},
	} {
		stream := `data: {"type":"response.reasoning_summary_text.delta","delta":"摘要"}
data: {"type":"response.output_text.delta","delta":"` + tc.delta + `"}
data: ` + tc.frame + "\n"
		var body, think string
		var done DonePayload
		err := streamResponsesSSE(strings.NewReader(stream), "id", func(event string, p any) {
			switch event {
			case EventChunk:
				body += p.(ChunkPayload).Delta
			case EventThink:
				think += p.(ChunkPayload).Delta
			case EventDone:
				done = p.(DonePayload)
			}
		}, func() {})
		if err != nil || body != tc.want || think != "摘要" || done.FinishReason != "stop" || done.NaturalEnd != tc.natural {
			t.Fatalf("%v %q %q %+v", err, body, think, done)
		}
	}
}
