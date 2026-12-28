package aitransport

// 三种协议的 SSE 工具轮与请求回放回归。
// 按前端的 index 拼接规则核对事件，并检查多轮请求的结果归属。

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

// 流在工具参数中途结束，逐帧检查刷新次数，避免 done 补发掩盖参数阶段漏计。
func TestStreamProgressDuringToolGeneration(t *testing.T) {
	for _, tc := range []struct {
		name   string
		parse  func(io.Reader, string, Emitter, func()) error
		frames []string
	}{
		{"openai", streamOpenAISSE, []string{
			`{"choices":[{"delta":{"reasoning_content":"想"}}]}`,
			`{"choices":[{"delta":{"content":"文"}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"read"}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{"}}]}}]}`,
		}},
		{"responses", streamResponsesSSE, []string{
			`{"type":"response.reasoning_summary_text.delta","delta":"想"}`,
			`{"type":"response.output_text.delta","delta":"文"}`,
			`{"type":"response.output_item.added","item":{"type":"function_call","name":"read","call_id":"a"}}`,
			`{"type":"response.function_call_arguments.delta","delta":"{"}`,
		}},
		{"anthropic", streamAnthropicSSE, []string{
			`{"type":"content_block_delta","delta":{"thinking":"想"}}`,
			`{"type":"content_block_delta","delta":{"signature":"sig"}}`,
			`{"type":"content_block_delta","delta":{"text":"文"}}`,
			`{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"a","name":"read"}}`,
			`{"type":"content_block_delta","index":1,"delta":{"partial_json":"{"}}`,
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var stream strings.Builder
			for i, frame := range tc.frames {
				stream.WriteString(": ping\n\ndata: " + frame + "\n\n")
				count := 0
				err := tc.parse(strings.NewReader(stream.String()), "t", func(string, any) {}, func() { count++ })
				if err == nil || count != i+1 {
					t.Fatalf("frame=%d touches=%d err=%v", i, count, err)
				}
			}
		})
	}
}

func TestSplitStreamCacheUsage(t *testing.T) {
	for _, tc := range []struct {
		name   string
		parse  func(io.Reader, string, Emitter, func()) error
		frames []string
		write  int
	}{
		{"openai", streamOpenAISSE, []string{
			`{"usage":{"prompt_tokens":120,"prompt_tokens_details":{"cached_tokens":80}}}`,
			`{"usage":{"completion_tokens":10}}`, "[DONE]",
		}, 0},
		{"responses", streamResponsesSSE, []string{
			`{"type":"response.in_progress","response":{"usage":{"input_tokens":120,"input_tokens_details":{"cached_tokens":80}}}}`,
			`{"type":"response.completed","response":{"usage":{"output_tokens":10}}}`,
		}, 0},
		{"anthropic", streamAnthropicSSE, []string{
			`{"type":"message_start","message":{"usage":{"input_tokens":30}}}`,
			`{"type":"message_delta","usage":{"cache_read_input_tokens":80,"cache_creation_input_tokens":10}}`,
			`{"type":"message_delta","usage":{"cache_read_input_tokens":80,"output_tokens":10}}`,
			`{"type":"message_stop"}`,
		}, 10},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got *aiUsage
			body := strings.NewReader("data: " + strings.Join(tc.frames, "\n\ndata: ") + "\n\n")
			err := tc.parse(body, "t", func(event string, payload any) {
				if event == EventDone {
					got = payload.(DonePayload).Usage
				}
			}, func() {})
			if err != nil || got == nil || got.PromptTokens != 120 || got.CachedTokens != 80 || got.CacheWriteTokens != tc.write || got.TotalTokens != 130 {
				t.Fatalf("usage=%+v err=%v", got, err)
			}
		})
	}
}

func TestParallelToolStreams(t *testing.T) {
	const a = `{"choices":[{"delta":{"tool_calls":[{"id":"a","function":{"name":"read","arguments":"{"}}]}}]}`
	const b = `{"choices":[{"delta":{"tool_calls":[{"id":"b","function":{"name":"read","arguments":"{\"b\":2}"}}]}}]}`
	const last = `{"choices":[{"delta":{"tool_calls":[{"id":"a","function":{"arguments":"\"a\":1}"}}]},"finish_reason":"tool_calls"}]}`
	const snapshot = `{"choices":[{"message":{"tool_calls":[{"id":"a","function":{"name":"read","arguments":"{\"a\":1}"}},{"id":"b","function":{"name":"read","arguments":"{\"b\":2}"}}]},"finish_reason":"tool_calls"}]}`
	const first = `{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"a","name":"read","input":{}}}`
	const second = `{"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"b","name":"read","input":{"b":2}}}`
	const partial = `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"a\":1}"}}`
	const completed = `{"type":"message_stop"}`
	const ra = `{"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_a","call_id":"a","name":"read"}}`
	const rb = `{"type":"response.output_item.done","output_index":2,"item":{"type":"function_call","id":"fc_b","call_id":"b","name":"read","arguments":"{\"b\":2}"}}`
	const rargs = `{"type":"response.function_call_arguments.done","item_id":"fc_a","output_index":1,"arguments":"{\"a\":1}"}`
	const rend = `{"type":"response.completed"}`
	for _, tc := range []struct {
		name   string
		frames []string
		reject bool
	}{
		{"chat/interleaved", []string{a, b, last}, false},
		{"chat/snapshot", []string{a, snapshot}, false},
		{"chat/ambiguous", []string{a, b, strings.Replace(last, `"id":"a",`, "", 1)}, true},
		{"chat/duplicate", []string{strings.Replace(a, `"id"`, `"index":0,"id"`, 1), strings.Replace(last, `"id"`, `"index":1,"id"`, 1)}, true},
		{"anthropic/sparse", []string{first, partial, second, completed}, false},
		{"anthropic/collision", []string{first, partial, strings.Replace(second, `"id":"b"`, `"id":"a"`, 1), completed}, true},
		{"responses/reversed", []string{rb, ra, rargs, rend}, false},
		{"responses/itemConflict", []string{ra, strings.Replace(rb, "fc_b", "fc_a", 1), rargs, rend}, true},
		{"responses/collision", []string{ra, strings.Replace(rb, `"call_id":"b"`, `"call_id":"a"`, 1), rargs, rend}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parse := streamOpenAISSE
			if strings.HasPrefix(tc.name, "anthropic/") {
				parse = streamAnthropicSSE
			}
			if strings.HasPrefix(tc.name, "responses/") {
				parse = streamResponsesSSE
			}
			calls := map[int]ToolCall{}
			var reason string
			err := parse(strings.NewReader("data: "+strings.Join(tc.frames, "\n\ndata: ")+"\n\n"), "id", func(event string, p any) {
				switch event {
				case EventToolCall:
					c := p.(ToolCallPayload)
					old := calls[c.Index]
					if c.CallId != "" {
						old.Id = c.CallId
					}
					if c.Name != "" {
						old.Name = c.Name
					}
					old.Arguments += c.ArgsDelta
					calls[c.Index] = old
				case EventDone:
					reason = p.(DonePayload).FinishReason
				}
			}, func() {})
			if tc.reject {
				if err == nil || reason != "" {
					t.Fatalf("冲突调用进入工具轮 %q %v", reason, err)
				}
				return
			}
			if err != nil || reason != "tool" || len(calls) != 2 {
				t.Fatalf("%v %s %+v", err, reason, calls)
			}
			if tc.name == "responses/reversed" && calls[0].Id != "a" {
				t.Fatalf("工具调度顺序错误 %+v", calls)
			}
			want := map[string]string{"a": `{"a":1}`, "b": `{"b":2}`}
			for _, call := range calls {
				if call.Name != "read" || call.Arguments == "" || call.Arguments != want[call.Id] {
					t.Fatalf("参数串线 %+v", calls)
				}
				delete(want, call.Id)
			}
		})
	}
}

func TestToolRoundRequestReplay(t *testing.T) {
	c := func(id string) ToolCall { return ToolCall{Id: id, Name: "read", Arguments: "{}"} }
	msgs := []Message{
		{Role: "user", Content: "开始"},
		{Role: "assistant", Content: "先读", ToolCalls: []ToolCall{c("a"), c("b")}},
		{Role: "tool", ToolCallId: "b", Content: "B"},
		{Role: "tool", ToolCallId: "a", Content: "A"},
		{Role: "assistant", ToolCalls: []ToolCall{c("a")}},
		{Role: "tool", ToolCallId: "a", Content: "C"},
	}
	for _, provider := range []string{"openai", "anthropic", "responses"} {
		t.Run(provider, func(t *testing.T) {
			cfg := Config{Provider: provider, Model: "m", BaseURL: "https://example.org/v1", APIKey: "test"}
			req, err := testTransport().buildChatRequest(context.Background(), cfg, msgs, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer req.Body.Close()
			var body map[string]any
			if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			var ids []string
			results := map[string]string{}
			list := body["messages"]
			if provider == "responses" {
				list = body["input"]
			}
			for i, v := range list.([]any) {
				m := v.(map[string]any)
				switch provider {
				case "openai":
					if calls, ok := m["tool_calls"].([]any); ok {
						for _, x := range calls {
							ids = append(ids, x.(map[string]any)["id"].(string))
						}
					}
					if m["role"] == "tool" {
						results[m["tool_call_id"].(string)] = m["content"].(string)
					}
				case "responses":
					if i == 1 && m["role"] != "assistant" {
						t.Fatalf("垫话顺序错误 %v", list)
					}
					if m["type"] == "function_call" {
						ids = append(ids, m["call_id"].(string))
					}
					if m["type"] == "function_call_output" {
						results[m["call_id"].(string)] = m["output"].(string)
					}
				case "anthropic":
					for _, x := range m["content"].([]any) {
						block := x.(map[string]any)
						if block["type"] == "tool_use" {
							ids = append(ids, block["id"].(string))
						}
						if block["type"] == "tool_result" {
							results[block["tool_use_id"].(string)] = block["content"].(string)
						}
					}
				}
			}
			if len(ids) != 3 || len(results) != 3 || ids[0] != "a" || ids[1] != "b" || results[ids[0]] != "A" || results[ids[1]] != "B" || results[ids[2]] != "C" {
				t.Fatalf("调用与结果不配对 %v %v", ids, results)
			}
			if msgs[4].ToolCalls[0].Id != "a" || msgs[5].ToolCallId != "a" {
				t.Fatal("请求改写了原始历史")
			}
		})
	}
	for name, bad := range map[string][]Message{
		"缺失": msgs[:3], "孤立": msgs[2:4], "重复结果": {msgs[1], msgs[2], msgs[2]},
		"重复调用": {{Role: "assistant", ToolCalls: []ToolCall{c("a"), c("a")}}, msgs[3]},
		"跨轮":   {msgs[1], msgs[2], msgs[0], msgs[3]},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := wireToolHistory(bad); err == nil {
				t.Fatal("接受了错误配对")
			}
		})
	}
}

func TestCompatibleToolFinish(t *testing.T) {
	const call = `{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"read","arguments":"{}"}}]}}]}`
	const stop = `{"choices":[{"delta":{},"finish_reason":"stop"}]}`
	const begin = `{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"c","name":"read","input":{}}}`
	const args = `{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{}"}}`
	const end = `{"type":"message_delta","delta":{"stop_reason":"end_turn"}}`
	const done = `{"type":"message_stop"}`
	for _, tc := range []struct {
		name                   string
		frames                 []string
		reason, wantArgs, text string
	}{
		{"chat/otherChoice", []string{strings.Replace(call, `"delta"`, `"index":1,"delta"`, 1), stop}, "stop", "", ""},
		{"chat/stop", []string{call, stop}, "tool", "{}", ""},
		{"chat/done", []string{call, "[DONE]"}, "tool", "{}", ""},
		{"chat/length", []string{call, strings.Replace(stop, "stop", "length", 1)}, "length", "{}", ""},
		{"chat/incomplete", []string{strings.Replace(call, "{}", "{", 1), stop}, "error", "{", ""},
		{"chat/filter", []string{call, strings.Replace(stop, "stop", "content_filter", 1)}, "stop", "{}", ""},
		{"chat/refusal", []string{`{"choices":[{"delta":{"refusal":"拒答"},"finish_reason":"stop"}]}`}, "stop", "", "拒答"},
		{"chat/legacy", []string{`{"choices":[{"delta":{"function_call":{"name":"read","arguments":"{}"}},"finish_reason":"function_call"}]}`}, "tool", "{}", ""},
		{"chat/snapshot", []string{`{"choices":[{"message":{"tool_calls":[{"id":"c","function":{"name":"read","arguments":{}}}]},"finish_reason":"stop"}]}`}, "tool", "{}", ""},
		{"chat/duplicate", []string{call, strings.Replace(call, "delta", "message", 1), stop}, "tool", "{}", ""},
		{"chat/missing", []string{strings.Replace(stop, "stop", "tool_calls", 1)}, "error", "", ""},
		{"anthropic/placeholder", []string{begin, done}, "error", "", ""},
		{"anthropic/emptyObject", []string{begin, `{"type":"content_block_stop","index":2}`, done}, "tool", "{}", ""},
		{"anthropic/stopLength", []string{begin, args, `{"type":"message_stop","stop_reason":"max_tokens"}`}, "length", "{}", ""},
		{"anthropic/end_turn", []string{begin, args, end, done}, "tool", "{}", ""},
		{"anthropic/message_stop", []string{begin, args, done}, "tool", "{}", ""},
		{"anthropic/inline", []string{strings.Replace(begin, "{}", `{"x":1}`, 1), end, done}, "tool", `{"x":1}`, ""},
		{"anthropic/deltaWins", []string{strings.Replace(begin, "{}", `{"x":1}`, 1), args, end, done}, "tool", "{}", ""},
		{"anthropic/length", []string{begin, args, strings.Replace(end, "end_turn", "max_tokens", 1), done}, "length", "{}", ""},
		{"anthropic/refusal", []string{begin, args, strings.Replace(end, "end_turn", "refusal", 1), done}, "stop", "{}", ""},
		{"anthropic/partial", []string{begin, strings.Replace(args, "{}", "{", 1), done}, "error", "{", ""},
		{"anthropic/server", []string{strings.Replace(begin, "tool_use", "server_tool_use", 1), args, end, done}, "stop", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parse := streamOpenAISSE
			if strings.HasPrefix(tc.name, "anthropic/") {
				parse = streamAnthropicSSE
			}
			var gotArgs, body, name, reason string
			stream := "data: " + strings.Join(tc.frames, "\n\ndata: ") + "\n\n"
			err := parse(strings.NewReader(stream), "id", func(event string, p any) {
				switch event {
				case EventToolCall:
					if reason != "" {
						t.Fatal("结束后又收到工具事件")
					}
					c := p.(ToolCallPayload)
					gotArgs += c.ArgsDelta
					name += c.Name
				case EventChunk:
					body += p.(ChunkPayload).Delta
				case EventDone:
					d := p.(DonePayload)
					if reason != "" || d.NaturalEnd {
						t.Fatalf("错误的终态 %+v", d)
					}
					reason = d.FinishReason
				}
			}, func() {})
			if err != nil && reason == "" {
				reason = "error"
			}
			if reason != tc.reason || gotArgs != tc.wantArgs || body != tc.text || (reason == "tool" && name != "read") || (err != nil && tc.reason != "error") {
				t.Fatalf("reason=%q name=%q args=%q body=%q err=%v", reason, name, gotArgs, body, err)
			}
		})
	}
}
