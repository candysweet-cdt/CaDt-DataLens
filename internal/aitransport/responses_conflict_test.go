package aitransport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func collectResponsesFrames(t *testing.T, frames []map[string]any) ([]ToolCallPayload, *DonePayload, error) {
	t.Helper()
	var stream strings.Builder
	for _, frame := range frames {
		raw, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		stream.WriteString("data: ")
		stream.Write(raw)
		stream.WriteString("\n\n")
	}
	var calls []ToolCallPayload
	var done *DonePayload
	err := streamResponsesSSE(strings.NewReader(stream.String()), "req-1", func(event string, payload any) {
		switch event {
		case EventToolCall:
			calls = append(calls, payload.(ToolCallPayload))
		case EventDone:
			p := payload.(DonePayload)
			done = &p
		}
	}, func() {})
	return calls, done, err
}

func responseFunctionCall(id, callID, name, args string) map[string]any {
	return map[string]any{
		"type": "function_call", "id": id, "call_id": callID,
		"name": name, "arguments": args, "status": "completed",
	}
}

func sameJSONText(t *testing.T, a, b string) bool {
	t.Helper()
	var va, vb any
	if err := json.Unmarshal([]byte(a), &va); err != nil {
		t.Fatalf("参数不是合法 JSON：%v", err)
	}
	if err := json.Unmarshal([]byte(b), &vb); err != nil {
		t.Fatalf("期望参数不是合法 JSON：%v", err)
	}
	return reflect.DeepEqual(va, vb)
}

// 同一工具调用在 output_item.done 与 response.completed 里的参数只差排版时，
// 属于同一个调用，不能把整轮拦下。
func TestResponsesToolArgumentsEquivalentSnapshots(t *testing.T) {
	for _, tc := range []struct {
		name, first, final string
	}{
		{"仅空白", `{"path":"a","n":1}`, "{\n  \"path\" : \"a\" ,\n  \"n\": 1\n}"},
		{"对象键顺序", `{"path":"a","nested":{"x":1,"y":[true,null]}}`, `{"nested":{"y":[true,null],"x":1},"path":"a"}`},
		{"数字与转义写法", `{"n":1,"ratio":1.50,"text":"中文"}`, `{"ratio":1.5,"n":1.0,"text":"\u4e2d\u6587"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			frames := []map[string]any{
				{"type": "response.output_item.done", "output_index": 1, "item": responseFunctionCall("fc_1", "call_1", "read_file", tc.first)},
				{"type": "response.completed", "response": map[string]any{
					"status": "completed",
					"output": []any{responseFunctionCall("fc_1", "call_1", "read_file", tc.final)},
				}},
			}
			calls, done, err := collectResponsesFrames(t, frames)
			if err != nil {
				t.Fatalf("等价参数被误判冲突：%v", err)
			}
			if len(calls) != 1 || done == nil || done.FinishReason != "tool" {
				t.Fatalf("工具未按一次调用投递：calls=%+v done=%+v", calls, done)
			}
			if calls[0].CallId != "call_1" || calls[0].Name != "read_file" || !sameJSONText(t, calls[0].ArgsDelta, tc.first) {
				t.Fatalf("投递的工具不对：%+v", calls[0])
			}
		})
	}
}

// function_call_arguments.done 先给出参数，终帧快照只重排键顺序时同样应放行。
func TestResponsesToolArgumentsEquivalentAcrossTerminals(t *testing.T) {
	frames := []map[string]any{
		{"type": "response.output_item.added", "output_index": 0, "item": map[string]any{
			"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "read_file", "arguments": "", "status": "in_progress",
		}},
		{"type": "response.function_call_arguments.done", "item_id": "fc_1", "output_index": 0, "arguments": `{"path":"a","options":{"deep":true,"limit":5}}`},
		{"type": "response.completed", "response": map[string]any{
			"status": "completed",
			"output": []any{responseFunctionCall("fc_1", "call_1", "read_file", `{ "options": { "limit": 5.0, "deep": true }, "path": "a" }`)},
		}},
	}
	calls, done, err := collectResponsesFrames(t, frames)
	if err != nil {
		t.Fatalf("参数完成帧与终帧等价却被拦截：%v", err)
	}
	if len(calls) != 1 || done == nil || done.FinishReason != "tool" {
		t.Fatalf("工具未按一次调用投递：calls=%+v done=%+v", calls, done)
	}
}

func TestResponsesToolCallTrueConflictsRemainBlocked(t *testing.T) {
	item := responseFunctionCall("fc_1", "call_1", "read_file", `{"path":"a"}`)
	for _, tc := range []struct {
		name      string
		first     map[string]any
		second    map[string]any
		wantField string
	}{
		{"参数值不同", item, responseFunctionCall("fc_1", "call_1", "read_file", `{"path":"b"}`), "arguments"},
		{"参数多键", item, responseFunctionCall("fc_1", "call_1", "read_file", `{"path":"a","extra":true}`), "arguments"},
		{
			"数组顺序不同",
			responseFunctionCall("fc_1", "call_1", "read_file", `{"paths":["a","b"]}`),
			responseFunctionCall("fc_1", "call_1", "read_file", `{"paths":["b","a"]}`),
			"arguments",
		},
		{
			"参数是不完整JSON",
			responseFunctionCall("fc_1", "call_1", "read_file", `{"path":"a"`),
			responseFunctionCall("fc_1", "call_1", "read_file", `{"path":"b"`),
			"arguments",
		},
		{"工具名不同", item, responseFunctionCall("fc_1", "call_1", "write_file", `{"path":"a"}`), "name"},
		{"输出项ID不同", item, responseFunctionCall("fc_2", "call_1", "read_file", `{"path":"a"}`), "item_id"},
		{"同一输出项的调用ID不同", item, responseFunctionCall("fc_1", "call_2", "read_file", `{"path":"a"}`), "call_id"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			frames := []map[string]any{
				{"type": "response.output_item.done", "output_index": 1, "item": tc.first},
				{"type": "response.completed", "response": map[string]any{"status": "completed", "output": []any{tc.second}}},
			}
			calls, done, err := collectResponsesFrames(t, frames)
			if err == nil || err.Error() != responsesCallConflictText {
				t.Fatalf("真实冲突未被拦截：err=%v calls=%+v done=%+v", err, calls, done)
			}
			if len(calls) != 0 || done != nil {
				t.Fatalf("冲突调用仍被投递：calls=%+v done=%+v", calls, done)
			}
			var conflict *responsesCallConflictError
			if !errors.As(err, &conflict) {
				t.Fatalf("错误类型不对：%T", err)
			}
			diag := conflict.Diagnostic()
			if !strings.Contains(diag, "字段="+tc.wantField) || !strings.Contains(diag, "response.output_item.done→response.completed") {
				t.Fatalf("诊断缺少字段或事件来源：%s", diag)
			}
		})
	}
}

func TestResponsesConflictDiagnosticRedactsArgumentText(t *testing.T) {
	frames := []map[string]any{
		{"type": "response.output_item.done", "output_index": 1, "item": responseFunctionCall("fc_1", "call_1", "read_file", `{"api_key":"secret-a","path":"a"}`)},
		{"type": "response.completed", "response": map[string]any{
			"status": "completed",
			"output": []any{responseFunctionCall("fc_1", "call_1", "read_file", `{"api_key":"secret-b","path":"a"}`)},
		}},
	}
	_, _, err := collectResponsesFrames(t, frames)
	var conflict *responsesCallConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("未得到冲突错误：%v", err)
	}
	diag := conflict.Diagnostic()
	for _, want := range []string{
		"字段=arguments",
		"response.output_item.done→response.completed",
		"JSON合法",
		"sha256=",
		"对象键 +0/-0/~1",
	} {
		if !strings.Contains(diag, want) {
			t.Fatalf("诊断缺少 %q：%s", want, diag)
		}
	}
	for _, forbidden := range []string{"secret-a", "secret-b", "api_key"} {
		if strings.Contains(diag, forbidden) {
			t.Fatalf("诊断泄露了参数内容 %q：%s", forbidden, diag)
		}
	}
}

func TestResponsesConflictLogsSanitizedDiagnostic(t *testing.T) {
	resetRateLimiter()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSEJSON(w, map[string]any{
			"type": "response.output_item.done", "output_index": 0,
			"item": responseFunctionCall("fc_1", "call_1", "read_file", `{"path":"a","token":"secret-old"}`),
		})
		writeSSEJSON(w, map[string]any{
			"type": "response.completed",
			"response": map[string]any{
				"status": "completed",
				"output": []any{responseFunctionCall("fc_1", "call_1", "read_file", `{"path":"b","token":"secret-new"}`)},
			},
		})
	}))
	defer server.Close()
	var mu sync.Mutex
	var logs []string
	tr := New(Deps{Logf: func(level, format string, args ...any) {
		mu.Lock()
		logs = append(logs, level+" "+fmt.Sprintf(format, args...))
		mu.Unlock()
	}})
	defer tr.chatHTTP.CloseIdleConnections()
	cfg := Config{BaseURL: server.URL + "/v1", Provider: "responses", Model: "gpt-6.3-astra", APIKey: "test", Proxy: "direct"}
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(context.Canceled)
	err := tr.StreamResponse(ctx, cancel, "sess-conflict", cfg, []Message{{Role: "user", Content: "hi"}}, nil, func(string, any) {}, 0)
	if err == nil || !strings.Contains(err.Error(), responsesCallConflictText) {
		t.Fatalf("StreamResponse 未返回冲突：%v", err)
	}
	mu.Lock()
	joined := strings.Join(logs, "\n")
	mu.Unlock()
	for _, want := range []string{"Responses 工具调用冲突已拦截", "sess-conflict", "gpt-6.3-astra", "字段=arguments", "response.output_item.done→response.completed"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("日志缺少 %q：%s", want, joined)
		}
	}
	for _, secret := range []string{"secret-old", "secret-new"} {
		if strings.Contains(joined, secret) {
			t.Fatalf("日志泄露参数原文 %q：%s", secret, joined)
		}
	}
}
