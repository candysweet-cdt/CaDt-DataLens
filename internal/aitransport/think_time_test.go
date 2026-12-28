package aitransport

// 用虚拟时钟给每个 SSE 帧间隔一秒，验证三种协议只累加思考区间。
// 在真实解析器上跑，包含 Responses 到终帧才发工具事件的路径。
import (
	"io"
	"testing"
	"testing/synctest"
	"time"
)

type timedThinkFrames []string

func (frames *timedThinkFrames) Read(p []byte) (int, error) {
	if len(*frames) == 0 {
		return 0, io.EOF
	}
	time.Sleep(time.Second)
	frame := "data: " + (*frames)[0] + "\n\n"
	*frames = (*frames)[1:]
	return copy(p, frame), nil
}

func TestStreamThinkTime(t *testing.T) {
	type parser func(io.Reader, string, Emitter, func()) error
	const think = `{"choices":[{"delta":{"reasoning_content":"想"}}]}`
	const text = `{"choices":[{"delta":{"content":"文"}}]}`
	const summary = `{"type":"response.reasoning_summary_text.delta","delta":"想"}`
	const complete = `{"type":"response.completed"}`
	const anthThink = `{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"想"}}`
	const anthStop = `{"type":"message_stop"}`
	for _, tc := range []struct {
		name   string
		parse  parser
		frames timedThinkFrames
		want   int64
	}{
		{"openai/text", streamOpenAISSE, timedThinkFrames{think, think, text, text, "[DONE]"}, 2000},
		{"openai/interleaved", streamOpenAISSE, timedThinkFrames{think, text, text, think, text, "[DONE]"}, 2000},
		{"openai/none", streamOpenAISSE, timedThinkFrames{text, "[DONE]"}, 0},
		{"openai/tool", streamOpenAISSE, timedThinkFrames{think,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"read","arguments":"{}"}}]}}]}`,
			`{"choices":[{"finish_reason":"tool_calls"}]}`, "[DONE]"}, 1000},
		{"openai/finish", streamOpenAISSE, timedThinkFrames{think, `{"choices":[{"finish_reason":"stop"}]}`, "[DONE]"}, 1000},
		{"responses/summary", streamResponsesSSE, timedThinkFrames{summary,
			`{"type":"response.reasoning_summary_text.done"}`,
			`{"type":"response.output_text.delta","delta":"正文"}`, complete}, 1000},
		{"responses/tool", streamResponsesSSE, timedThinkFrames{summary,
			`{"type":"response.output_item.added","item":{"type":"function_call","name":"read","id":"a","call_id":"b"}}`,
			`{"type":"response.output_item.done","item":{"type":"function_call","name":"read","id":"a","call_id":"b","arguments":"{}"}}`, complete}, 1000},
		{"responses/text", streamResponsesSSE, timedThinkFrames{
			`{"type":"response.reasoning_text.delta","delta":"想"}`, `{"type":"response.output_text.delta","delta":"答"}`, complete}, 1000},
		{"anthropic/block", streamAnthropicSSE, timedThinkFrames{anthThink,
			`{"type":"content_block_stop","index":0}`, `{"type":"content_block_delta","delta":{"text":"正文"}}`, anthStop}, 1000},
		{"anthropic/signature", streamAnthropicSSE, timedThinkFrames{anthThink,
			`{"type":"content_block_delta","delta":{"signature":"s"}}`, `{"type":"content_block_stop"}`, anthStop}, 1000},
		{"anthropic/only", streamAnthropicSSE, timedThinkFrames{anthThink, anthThink, anthStop}, 2000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var done []int64
				frames := tc.frames
				err := tc.parse(&frames, "t", func(event string, payload any) {
					if event == EventDone {
						done = append(done, payload.(DonePayload).ThinkMs)
					}
				}, func() {})
				if err != nil || len(done) != 1 || done[0] != tc.want {
					t.Fatalf("thinkMs=%v want %d err=%v", done, tc.want, err)
				}
			})
		})
	}
}
