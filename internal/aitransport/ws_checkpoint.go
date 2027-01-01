package aitransport

// ws_checkpoint.go：只在物理连接的租约里寄存前缀摘要，不保留整份用户输入。
// 使用即将上网的 Responses 形状进行比较，不以消息条数、轮号或上游会话头代替内容。
import (
	"encoding/json"
	"maps"
	"strings"
)

type wsCheckpoint struct {
	id, options, prefix, thoughts string
	size                          int
}

// 按 assistant 对应的首个 input 项定位，只核对摘要。历史被瘦身、修改或脱敏后不复用。
func wsThoughts(messages []Message) map[int]string {
	out := make(map[int]string)
	index := 0
	for _, m := range messages {
		switch strings.ToLower(strings.TrimSpace(m.Role)) {
		case "system", "developer":
			continue
		case "tool":
			index++
			continue
		case "assistant":
			if m.Thinking != "" {
				out[index] = wsDigest(m.Thinking)
			}
		}
		if m.Content != "" || len(m.Images) > 0 {
			index++
		}
		index += len(m.ToolCalls)
	}
	return out
}

func wsOptions(body map[string]any) string {
	params := maps.Clone(body)
	delete(params, "input")
	return wsDigest(params)
}

func (r *wsRoute) frame(state any) ([]byte, bool, error) {
	cp, ok := state.(*wsCheckpoint)
	input, _ := r.payload["input"].([]any)
	if ok && cp != nil && cp.size < len(input) && cp.thoughts == wsDigest(r.thoughts) && cp.options == wsOptions(r.payload) && cp.prefix == wsDigest(input[:cp.size]) {
		// 通用 Responses 不假设模型、工具和 instructions 会自动继承。只有 OpenCode Go 明确支持省略。
		frame := map[string]any{"type": "response.create"}
		if !r.openCode {
			frame = maps.Clone(r.payload)
		}
		frame["previous_response_id"] = cp.id
		frame["input"] = input[cp.size:]
		data, err := json.Marshal(frame)
		return data, true, err
	}
	if len(r.thoughts) > 0 {
		return nil, false, nil
	} // 需要原 Chat 协议回传 reasoning_content
	data, err := json.Marshal(r.payload)
	return data, false, err
}

// 只接受能够由下轮本地历史精确重建的终帧。未知输出、缺 ID、拒答、缺参或推理私有项禁止续接。
func (r *wsRoute) checkpoint(ev responsesStreamEvent, thought string) *wsCheckpoint {
	reply := ev.Response
	if ev.Type != "response.completed" || reply == nil || strings.TrimSpace(reply.ID) == "" || len(reply.Output) == 0 || (reply.Status != "" && reply.Status != "completed") {
		return nil
	}
	input, _ := r.payload["input"].([]any)
	prefix := input[:len(input):len(input)]
	for _, item := range reply.Output {
		if item.Status != "" && item.Status != "completed" {
			return nil
		}
		switch item.Type {
		case "reasoning":
			// 仅适配与本轮已投递思考逐字一致的单段；不推测隐藏或加密推理项。
			if r.thoughts == nil || thought == "" || len(prefix) != len(input) || len(item.Content) != 1 || item.Content[0].Type != "reasoning_text" || item.Content[0].Text != thought {
				return nil
			}
		case "message":
			if len(item.Content) != 1 || item.Content[0].Type != "output_text" || item.Content[0].Text == "" {
				return nil
			}
			prefix = append(prefix, map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "output_text", "text": item.Content[0].Text}}})
		case "function_call":
			if item.CallId == "" || item.Name == "" || !json.Valid([]byte(item.Arguments)) || strings.TrimSpace(item.Arguments) != item.Arguments {
				return nil
			}
			prefix = append(prefix, map[string]any{"type": "function_call", "call_id": item.CallId, "name": item.Name, "arguments": item.Arguments})
		default:
			return nil
		}
	}
	if len(prefix) == len(input) {
		return nil
	}
	if r.thoughts != nil && thought != "" {
		r.thoughts[len(input)] = wsDigest(thought)
	}
	return &wsCheckpoint{id: reply.ID, options: wsOptions(r.payload), prefix: wsDigest(prefix), size: len(prefix), thoughts: wsDigest(r.thoughts)}
}
