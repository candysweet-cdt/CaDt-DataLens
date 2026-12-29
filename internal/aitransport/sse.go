package aitransport

// AI 流式解析与传输：OpenAI/Anthropic SSE 解码、状态错误文本、HTTP 客户端与代理。

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// 保持工具增量即时可见。仅在网关漏报工具结束原因时，额外检查
// 每个调用是否有名字和完整 JSON 对象，不能把截断的参数交给前端补全执行。
type streamTool struct {
	id     string
	name   string
	args   strings.Builder
	closed bool   // Anthropic content_block_stop
	input  string // Anthropic 起始块的完整输入，仅在没有 partial_json 时用
}

type streamTools map[int]*streamTool

func (tools streamTools) finish(reason string, infer bool) (string, error) {
	if reason != "tool" && (!infer || len(tools) == 0) {
		return reason, nil
	}
	if len(tools) == 0 {
		return "", errors.New("模型报告工具调用，但未返回调用内容")
	}
	seen := make(map[string]bool)
	for _, tool := range tools {
		if tool.id != "" && seen[tool.id] {
			return "", errors.New("同一批次的工具调用 ID 重复，未执行")
		}
		seen[tool.id] = true
		if strings.TrimSpace(tool.name) == "" {
			return "", fmt.Errorf("%w：工具调用缺少名称", ErrStreamTruncated)
		}
		// 显式工具轮沿用前端的参数校验与错误回传。
		if reason == "tool" {
			continue
		}
		args := strings.TrimSpace(tool.args.String())
		if !strings.HasPrefix(args, "{") || !json.Valid([]byte(args)) {
			return "", fmt.Errorf("%w：工具参数不完整，未执行", ErrStreamTruncated)
		}
	}
	return "tool", nil
}

// 同批工具分帧到达时，数组位置经常重新从 0 开始。显式 index 优先，
// 缺 index 按调用 ID 续接。多个并行调用间无法归属的裸参数不能猜测。
func (tools streamTools) chatIndex(call openAIToolCallDelta, pos, count int) (int, error) {
	if call.Index != nil {
		idx := *call.Index
		if prev := tools[idx]; prev != nil && prev.id != "" && call.Id != "" && prev.id != call.Id {
			return 0, errors.New("同一工具序号对应多个调用 ID，未执行")
		}
		return idx, nil
	}
	if call.Id != "" {
		for idx, t := range tools {
			if t.id == call.Id {
				return idx, nil
			}
		}
		for tools[pos] != nil && tools[pos].id != "" {
			pos++
		}
		return pos, nil
	}
	if count == 1 && len(tools) > 0 {
		if len(tools) > 1 {
			return 0, errors.New("并行工具参数缺少序号和调用 ID，未执行")
		}
		for idx := range tools {
			return idx, nil
		}
	}
	return pos, nil
}

func (tools streamTools) feedChat(id string, calls []openAIToolCallDelta, snapshot bool, emit Emitter) error {
	for pos, call := range calls {
		index, err := tools.chatIndex(call, pos, len(calls))
		if err != nil {
			return err
		}
		tool := tools[index]
		if tool == nil {
			tool = &streamTool{}
			tools[index] = tool
		}
		args, name := call.argumentsText(), call.Function.Name
		if snapshot {
			if tool.name != "" && name != "" && tool.name != name {
				return errors.New("工具快照名称与已接收的调用不一致")
			}
			if tool.name != "" {
				name = ""
			}
			if args != "" && tool.args.Len() != 0 {
				if !strings.HasPrefix(args, tool.args.String()) {
					return errors.New("工具快照参数与已接收的增量不一致")
				}
				args = args[tool.args.Len():]
			}
			if name == "" && args == "" && tool.id != "" {
				continue
			}
		}
		tool.id = cmp.Or(call.Id, tool.id)
		tool.name = cmp.Or(name, tool.name)
		tool.args.WriteString(args)
		emit(EventToolCall, ToolCallPayload{Id: id, Index: index, CallId: call.Id, Name: name, ArgsDelta: args})
	}
	return nil
}

func (d openAIChoiceDelta) calls() []openAIToolCallDelta {
	if len(d.ToolCalls) == 0 && d.FunctionCall != nil {
		return []openAIToolCallDelta{{Function: *d.FunctionCall}}
	}
	return d.ToolCalls
}

// 只在解析出实际增量时重置空闲计时。空行、注释、ping、usage 和空 delta
// 只能证明连接还在，不能证明生成仍在推进。未透传的参数和签名在解析处另计。
func streamProgressEmitter(emit Emitter, touch func()) Emitter {
	return func(event string, payload any) {
		switch p := payload.(type) {
		case ChunkPayload:
			if p.Delta != "" {
				touch()
			}
		case ToolCallPayload:
			if p.Name != "" || p.ArgsDelta != "" || p.CallId != "" {
				touch()
			}
		}
		emit(event, payload)
	}
}

// ===== OpenAI SSE 流 =====
func streamOpenAISSE(body io.Reader, id string, emit Emitter, touch func()) error {
	var thinking streamThinkTime
	emit = thinking.wrap(streamProgressEmitter(emit, touch))
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64<<10), 4<<20)

	rawReason := ""
	tools := make(streamTools)
	sawRefusal := false
	textLen := 0
	var usage aiUsage
	var timings *aiChatTimings
	emitDone := func() error {
		reason := aiFinishReason(rawReason)
		if rawReason == "" {
			reason = "unknown"
		}
		if sawRefusal && reason == "tool" {
			reason = "stop"
		}
		finishReason, err := tools.finish(reason, !sawRefusal && (rawReason == "" || rawReason == "stop"))
		if err != nil {
			return err
		}
		aiMergeTimings(&usage, timings)
		payload := DonePayload{
			Id:           id,
			FinishReason: finishReason,
			NaturalEnd:   rawReason == "stop" && len(tools) == 0 && !sawRefusal && textLen > 0,
		}
		if usage.TotalTokens > 0 || usage.PromptTokens > 0 || usage.CompletionTokens > 0 || usage.CachedTokens > 0 || usage.CacheWriteTokens > 0 {
			payload.Usage = &usage
		}
		emit(EventDone, payload)
		return nil
	}

	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" {
			continue
		}
		if data == "[DONE]" {
			// 只发 [DONE] 不给 finish_reason 的网关不少（免费/中转通道尤甚）：内容是否
			// 完整无从判断，标 unknown 留痕（前端据此对「话说到一半」的结尾提示可继续），
			// 但不当传输故障重试——[DONE] 就是上游明确的收尾信号。
			return emitDone()
		}
		var chunk openAIStreamChunk
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			return fmt.Errorf("解析流式响应失败：%w", err)
		}
		if chunk.Error != nil {
			return chunk.Error.failure("OpenAI 兼容接口返回未知错误")
		}
		if chunk.Usage != nil {
			// 兼容网关可能分帧上报输入、缓存与输出，尾帧缺字段不能清掉前帧。
			usage.PromptTokens = max(usage.PromptTokens, chunk.Usage.PromptTokens)
			usage.CompletionTokens = max(usage.CompletionTokens, chunk.Usage.CompletionTokens)
			usage.TotalTokens = max(usage.TotalTokens, chunk.Usage.TotalTokens, usage.PromptTokens+usage.CompletionTokens)
			usage.CachedTokens = max(usage.CachedTokens, chunk.Usage.PromptCacheHitTokens)
			if details := chunk.Usage.PromptTokensDetails; details != nil && details.CachedTokens > usage.CachedTokens {
				usage.CachedTokens = details.CachedTokens
			}
			if details := chunk.Usage.CompletionTokensDetails; details != nil {
				usage.ReasoningTokens = max(usage.ReasoningTokens, details.ReasoningTokens)
			}
		}
		if chunk.Timings != nil {
			timings = chunk.Timings
		}
		for _, choice := range chunk.Choices {
			// 一次只展示一个候选，不能把其他候选的调用拼入当前轮。
			if choice.Index != 0 {
				continue
			}
			delta := choice.Delta
			// 部分兼容网关将完整消息放在 message，避免重复回放已收到的增量。
			if msg := choice.Message; msg != nil {
				if textLen == 0 && delta.Content == "" {
					delta.Content = msg.Content
				}
				if !sawRefusal && delta.Refusal == "" {
					delta.Refusal = msg.Refusal
				}
			}
			// DeepSeek/Qwen/GLM 系用 reasoning_content，OpenRouter 归一为 reasoning。两者是同一内容的两种字段名：部分中转网关会同时填两个字段且值相同，若各 emit 一次，思考链会逐字重复（表现为每个词连着出现两遍）。故二选一：优先 reasoning_content，为空才回退 reasoning，每条 delta 只发一次。
			// 注意：推理流的分块边界常带空格/换行，不能 TrimSpace，否则英文思考链会粘连。
			think := delta.ReasoningContent
			if think == "" {
				think = delta.Reasoning
			}
			if think != "" {
				emit(EventThink, ChunkPayload{Id: id, Delta: think})
			}
			if err := tools.feedChat(id, delta.calls(), false, emit); err != nil {
				return err
			}
			if choice.Message != nil {
				if err := tools.feedChat(id, choice.Message.calls(), true, emit); err != nil {
					return err
				}
			}
			if delta.Refusal != "" {
				sawRefusal = true
				if delta.Content == "" {
					delta.Content = delta.Refusal
				}
			}
			if delta.Content != "" {
				textLen += len(delta.Content)
				emit(EventChunk, ChunkPayload{Id: id, Delta: delta.Content})
			}
			if choice.FinishReason != nil && *choice.FinishReason != "" {
				thinking.stop()
				rawReason = strings.ToLower(strings.TrimSpace(*choice.FinishReason))
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	// 静默截断守卫：流被干净地关闭但既没收到 [DONE] 也没收到 finish_reason——
	// 生成中途被掐断却不报错，半截内容会被当成完整结果落盘，比报错更危险。
	if rawReason == "" {
		return fmt.Errorf("%w：流结束但没有终止标记（无 finish_reason / [DONE]），生成可能不完整。可直接重试", ErrStreamTruncated)
	}
	return emitDone()
}

// ===== Responses SSE 流 =====
// responsesStreamEvent：只解析 Responses SSE 里会映射到 ai-* 事件的字段。
// 网关普遍会在 data JSON 里带 type；event: 行即使存在也不影响，这里逐行只读 data:。
type responsesStreamEvent struct {
	Type         string          `json:"type"`
	Delta        string          `json:"delta"`
	Text         string          `json:"text"`
	Refusal      string          `json:"refusal"`
	ContentIndex int             `json:"content_index"`
	Code         json.RawMessage `json:"code"`
	Message      string          `json:"message"`
	Index        *int            `json:"output_index"`
	ItemID       string          `json:"item_id"`
	Arguments    string          `json:"arguments"`
	Item         *responsesItem  `json:"item"`
	Response     *struct {
		Status            string          `json:"status"`
		Output            []responsesItem `json:"output"`
		IncompleteDetails *struct {
			Reason string `json:"reason"`
		} `json:"incomplete_details"`
		Error *streamAPIError `json:"error"`
		Usage *struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
			TotalTokens  int `json:"total_tokens"`
			InputDetails *struct {
				CachedTokens int `json:"cached_tokens"`
			} `json:"input_tokens_details"`
			OutputDetails *struct {
				ReasoningTokens int `json:"reasoning_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`
	} `json:"response"`
	Error *streamAPIError `json:"error"`
}

type responsesItem struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	CallId    string `json:"call_id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
	Status    string `json:"status"`
	Content   []struct {
		Type    string `json:"type"`
		Text    string `json:"text"`
		Refusal string `json:"refusal"`
	} `json:"content"`
}

// 同一调用可在 added、参数完成、item 完成和最终快照中多次出现。
// 只保留完整参数，等终态确认后再投递，避免工具重复执行或执行截断的调用。
type responsesCall struct {
	conflict  bool
	item      responsesItem
	index     *int
	ready     bool
	sources   responsesValueSources
	conflicts []responsesConflictDetail
}

// 记录各字段首次被填入的事件类型，仅用于冲突诊断。
type responsesValueSources struct {
	id, callID, name, args string
}

func (s responsesValueSources) forField(field string) string {
	switch field {
	case "item_id":
		return s.id
	case "call_id":
		return s.callID
	case "name":
		return s.name
	case "arguments":
		return s.args
	}
	return ""
}

func (call *responsesCall) noteConflict(field, source, before, after string) {
	call.conflict = true
	call.conflicts = append(call.conflicts, responsesConflictDetail{
		field: field, from: call.sources.forField(field), to: source, oldVal: before, newVal: after,
	})
}

type responsesCalls []responsesCall

func (calls *responsesCalls) merge(item responsesItem, index *int, ready bool, source string) {
	if item.Type != "function_call" {
		return
	}
	for i := range *calls {
		call := &(*calls)[i]
		old := &call.item
		switch {
		case item.CallId != "" && old.CallId != "":
			if item.CallId != old.CallId {
				if item.ID != "" && old.ID == item.ID {
					call.noteConflict("call_id", source, old.CallId, item.CallId)
					return
				}
				continue
			}
		case item.ID != "" && old.ID != "":
			if item.ID != old.ID {
				continue
			}
		default:
			if index == nil || call.index == nil || *index != *call.index {
				continue
			}
		}
		switch {
		case old.ID != "" && item.ID != "" && old.ID != item.ID:
			call.noteConflict("item_id", source, old.ID, item.ID)
		case old.Name != "" && item.Name != "" && old.Name != item.Name:
			call.noteConflict("name", source, old.Name, item.Name)
		case call.ready && ready && old.Arguments != "" && item.Arguments != "" && !responsesArgsEquivalent(old.Arguments, item.Arguments):
			call.noteConflict("arguments", source, old.Arguments, item.Arguments)
		}
		call.index = cmp.Or(call.index, index)
		if item.CallId != "" && old.CallId == "" {
			old.CallId = item.CallId
			call.sources.callID = source
		}
		if item.ID != "" && old.ID == "" {
			old.ID = item.ID
			call.sources.id = source
		}
		if item.Name != "" && old.Name == "" {
			old.Name = item.Name
			call.sources.name = source
		}
		if item.Arguments != "" && old.Arguments == "" {
			old.Arguments = item.Arguments
			call.sources.args = source
		}
		if ready {
			old.Status = item.Status
		}
		call.ready = call.ready || ready
		return
	}
	call := responsesCall{item: item, index: index, ready: ready}
	if item.CallId != "" {
		call.sources.callID = source
	}
	if item.ID != "" {
		call.sources.id = source
	}
	if item.Name != "" {
		call.sources.name = source
	}
	if item.Arguments != "" {
		call.sources.args = source
	}
	*calls = append(*calls, call)
}

func (calls responsesCalls) send(id string, emit Emitter) error {
	indexed := true
	for _, call := range calls {
		indexed = indexed && call.index != nil
		item := call.item
		if call.conflict {
			return &responsesCallConflictError{details: call.conflicts}
		}
		if !call.ready || strings.TrimSpace(item.Name) == "" || strings.TrimSpace(item.Arguments) == "" || (item.Status != "" && item.Status != "completed") {
			return fmt.Errorf("%w：Responses 工具调用不完整，未执行", ErrStreamTruncated)
		}
	}
	// 完成事件可能逆序到达，写操作的调度顺序仍以模型输出为准。
	if indexed {
		sort.SliceStable(calls, func(i, j int) bool { return *calls[i].index < *calls[j].index })
	}
	for i, call := range calls {
		item := call.item
		callID := item.CallId
		if callID == "" {
			callID = fmt.Sprintf("responses-call-%s-%d", id, i)
		}
		emit(EventToolCall, ToolCallPayload{Id: id, Index: i, CallId: callID, Name: item.Name, ArgsDelta: item.Arguments})
	}
	return nil
}

// 同一段正文可能通过 delta、段完成、消息快照和终帧重复抵达。
// 按输出项和内容段分别记录，前面的垫话不能遮掉下一项仅有的完整正文。
type responsesText struct {
	seen    map[[2]int]bool
	refused bool
	chunk   func(string)
}

func (out *responsesText) add(part [2]int, text string, refusal, snapshot bool) {
	if text == "" {
		return
	}
	out.refused = out.refused || refusal
	if snapshot && out.seen[part] {
		return
	}
	out.seen[part] = true
	out.chunk(text)
}

func (out *responsesText) message(index int, item responsesItem) {
	if item.Type != "message" {
		return
	}
	for i, part := range item.Content {
		switch part.Type {
		case "output_text":
			out.add([2]int{index, i}, part.Text, false, true)
		case "refusal":
			out.add([2]int{index, i}, part.Refusal, true, true)
		}
	}
}

func responsesEventError(ev responsesStreamEvent) error {
	detail := ev.Error
	if detail == nil && ev.Response != nil {
		detail = ev.Response.Error
	}
	if ev.Type == "response.cancelled" || (ev.Response != nil && ev.Response.Status == "cancelled") {
		message := ev.Message
		if detail != nil {
			message = cmp.Or(detail.Message, message)
		}
		return permanentStreamError{errors.New(cmp.Or(message, "Responses 流式响应失败（cancelled）"))}
	}
	if detail == nil && ev.Type != "error" && ev.Type != "response.failed" {
		return nil
	}
	var failure streamAPIError
	if detail != nil {
		failure = *detail
	}
	if len(failure.Code) == 0 {
		failure.Code = ev.Code
	}
	return failure.failure(cmp.Or(strings.TrimSpace(ev.Message), "Responses 流式响应失败（"+ev.Type+"）"))
}

// streamResponsesSSE 把 Responses 事件流归一成现有的 ai-chunk / ai-think /
// ai-toolcall / ai-done。完整工具调用统一在终态发送。
func streamResponsesSSE(body io.Reader, id string, emit Emitter, touch func()) (err error) {
	var thinking streamThinkTime
	emit = thinking.wrap(streamProgressEmitter(emit, touch))
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64<<10), 4<<20)

	finishReason := "stop"
	completed := false
	out := responsesText{seen: make(map[[2]int]bool), chunk: func(text string) {
		emit(EventChunk, ChunkPayload{Id: id, Delta: text})
	}}
	var usage aiUsage
	var calls responsesCalls
	sawArguments := false
	defer func() {
		if err != nil && (len(calls) != 0 || sawArguments) {
			err = &InterruptedToolError{err}
		}
	}()
	emitDone := func() error {
		if len(calls) > 0 && finishReason == "stop" {
			if err := calls.send(id, emit); err != nil {
				return err
			}
			finishReason = "tool"
		}
		payload := DonePayload{
			Id:           id,
			FinishReason: finishReason,
			NaturalEnd:   completed && len(calls) == 0 && !out.refused && len(out.seen) > 0,
		}
		if usage.TotalTokens > 0 || usage.PromptTokens > 0 || usage.CompletionTokens > 0 || usage.CachedTokens > 0 {
			payload.Usage = &usage
		}
		emit(EventDone, payload)
		return nil
	}

	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" {
			continue
		}
		if data == "[DONE]" {
			return emitDone()
		}
		var ev responsesStreamEvent
		if err := json.Unmarshal([]byte(data), &ev); err != nil {
			return fmt.Errorf("解析 Responses 流式响应失败：%w", err)
		}
		if err := responsesEventError(ev); err != nil {
			return err
		}
		if ev.Response != nil && ev.Response.Usage != nil {
			u := ev.Response.Usage
			usage.PromptTokens = max(usage.PromptTokens, u.InputTokens)
			usage.CompletionTokens = max(usage.CompletionTokens, u.OutputTokens)
			usage.TotalTokens = max(usage.TotalTokens, u.TotalTokens, usage.PromptTokens+usage.CompletionTokens)
			if u.InputDetails != nil {
				usage.CachedTokens = max(usage.CachedTokens, u.InputDetails.CachedTokens)
			}
			if u.OutputDetails != nil {
				usage.ReasoningTokens = max(usage.ReasoningTokens, u.OutputDetails.ReasoningTokens)
			}
		}
		index := 0
		if ev.Index != nil {
			index = *ev.Index
		}
		part := [2]int{index, ev.ContentIndex}
		switch ev.Type {
		case "response.output_text.delta", "response.refusal.delta":
			out.add(part, ev.Delta, ev.Type == "response.refusal.delta", false)
		case "response.output_text.done":
			out.add(part, ev.Text, false, true)
		case "response.refusal.done":
			out.add(part, ev.Refusal, true, true)
		case "response.reasoning_text.delta", "response.reasoning_summary_text.delta":
			if ev.Delta != "" {
				emit(EventThink, ChunkPayload{Id: id, Delta: ev.Delta})
			}
		case "response.reasoning_text.done", "response.reasoning_summary_text.done", "response.reasoning_summary_part.done":
			thinking.stop()
		case "response.output_item.added", "response.output_item.done":
			if ev.Item != nil {
				done := ev.Type == "response.output_item.done"
				if done || ev.Item.Type == "function_call" || ev.Item.Type == "message" {
					thinking.stop()
				}
				if ev.Item.Type == "function_call" && (ev.Item.Name != "" || ev.Item.CallId != "" || ev.Item.Arguments != "") {
					touch()
				}
				calls.merge(*ev.Item, ev.Index, done, ev.Type)
				if done {
					out.message(index, *ev.Item)
				}
			}
		case "response.function_call_arguments.delta":
			thinking.stop()
			if ev.Delta != "" {
				touch()
			}
			sawArguments = true
		case "response.function_call_arguments.done":
			thinking.stop()
			if ev.Arguments != "" {
				touch()
			}
			calls.merge(responsesItem{Type: "function_call", ID: ev.ItemID, Arguments: ev.Arguments}, ev.Index, true, ev.Type)
		case "response.completed", "response.incomplete":
			completed = ev.Type == "response.completed"
			if r := ev.Response; r != nil {
				switch r.Status {
				case "failed", "cancelled":
					return fmt.Errorf("Responses 流式响应失败（%s）", r.Status)
				case "incomplete":
					completed = false
				}
				if !completed && r.IncompleteDetails != nil && r.IncompleteDetails.Reason == "content_filter" {
					return errors.New("Responses 输出被内容过滤器中止")
				}
				for i, item := range r.Output {
					calls.merge(item, &i, true, ev.Type)
					out.message(i, item)
				}
			}
			if !completed {
				finishReason = "length"
			}
			return emitDone()
		case "error", "response.failed", "response.cancelled":
			return errors.New("Responses 流式响应失败（" + ev.Type + "）")
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	// 静默截断守卫：Responses 正常结束必有 response.completed / response.incomplete。
	return fmt.Errorf("%w：流结束但没有终止事件（response.completed），生成可能不完整。可直接重试", ErrStreamTruncated)
}

// ===== Anthropic SSE 流 =====
func streamAnthropicSSE(body io.Reader, id string, emit Emitter, touch func()) error {
	var thinking streamThinkTime
	emit = thinking.wrap(streamProgressEmitter(emit, touch))
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64<<10), 4<<20)

	eventName := ""
	var dataLines []string
	rawStopReason := ""
	tools := make(streamTools)
	textLen := 0
	var usage aiUsage
	signature := strings.Builder{}
	// Anthropic 的 input_tokens 不含缓存读写量，三项分开合并以免重复累加。
	mergeInput := func(input, read, write int) {
		uncached := usage.PromptTokens - usage.CachedTokens - usage.CacheWriteTokens
		usage.CachedTokens = max(usage.CachedTokens, read)
		usage.CacheWriteTokens = max(usage.CacheWriteTokens, write)
		usage.PromptTokens = max(uncached, input) + usage.CachedTokens + usage.CacheWriteTokens
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	}

	emitDone := func() error {
		for index, tool := range tools {
			if tool.args.Len() != 0 || tool.input == "" || tool.input == "null" {
				continue
			}
			// 起始块的空对象可能只是占位符。未见块结束时不据此推断无参调用。
			if !tool.closed && strings.Trim(tool.input, "{} \r\n\t") == "" {
				continue
			}
			tool.args.WriteString(tool.input)
			emit(EventToolCall, ToolCallPayload{Id: id, Index: index, ArgsDelta: tool.input})
		}
		finishReason, err := tools.finish(aiFinishReason(rawStopReason), rawStopReason == "" || rawStopReason == "end_turn")
		if err != nil {
			return err
		}
		payload := DonePayload{
			Id:                id,
			FinishReason:      finishReason,
			ThinkingSignature: signature.String(),
			NaturalEnd:        rawStopReason == "end_turn" && len(tools) == 0 && textLen > 0,
		}
		if usage.TotalTokens > 0 || usage.PromptTokens > 0 || usage.CompletionTokens > 0 || usage.CachedTokens > 0 || usage.CacheWriteTokens > 0 {
			payload.Usage = &usage
		}
		emit(EventDone, payload)
		return errAnthropicDone
	}

	dispatch := func(event, data string) error {
		if strings.TrimSpace(data) == "" {
			return nil
		}
		var envelope anthropicStreamChunk
		if err := json.Unmarshal([]byte(data), &envelope); err != nil {
			return fmt.Errorf("解析 Anthropic 流失败：%w", err)
		}
		if event == "" {
			event = envelope.Type
		}
		switch event {
		case "message_start":
			if envelope.Message != nil {
				u := envelope.Message.Usage
				mergeInput(u.InputTokens, u.CacheReadInputTokens, u.CacheCreationInputTokens)
			}
		case "content_block_start":
			if block := envelope.ContentBlock; block != nil {
				if block.Type != "thinking" {
					thinking.stop()
				}
				switch block.Type {
				case "text":
					if block.Text != "" {
						textLen += len(block.Text)
						emit(EventChunk, ChunkPayload{Id: id, Delta: block.Text})
					}
				case "thinking":
					if block.Thinking != "" {
						emit(EventThink, ChunkPayload{Id: id, Delta: block.Thinking})
					}
					if block.Signature != "" {
						touch()
						signature.WriteString(block.Signature)
					}
				case "tool_use":
					if tools[envelope.Index] != nil {
						return errors.New("Anthropic 工具块序号重复，未执行")
					}
					tools[envelope.Index] = &streamTool{id: block.Id, name: block.Name, input: string(block.Input)}
					emit(EventToolCall, ToolCallPayload{
						Id:     id,
						Index:  envelope.Index,
						CallId: block.Id,
						Name:   block.Name,
					})
				}
			}
		case "content_block_delta":
			if delta := envelope.Delta; delta != nil {
				if delta.Text != "" {
					textLen += len(delta.Text)
					emit(EventChunk, ChunkPayload{Id: id, Delta: delta.Text})
				}
				if delta.Thinking != "" {
					emit(EventThink, ChunkPayload{Id: id, Delta: delta.Thinking})
				}
				if delta.Signature != "" {
					touch()
					thinking.stop()
					signature.WriteString(delta.Signature)
				}
				// server_tool_use 的输入也会走 partial_json，不能转成本地调用。
				if tool := tools[envelope.Index]; tool != nil && delta.PartialJson != "" {
					tool.args.WriteString(delta.PartialJson)
					emit(EventToolCall, ToolCallPayload{
						Id:        id,
						Index:     envelope.Index,
						ArgsDelta: delta.PartialJson,
					})
				}
			}
		case "content_block_stop":
			thinking.stop()
			if tool := tools[envelope.Index]; tool != nil {
				tool.closed = true
			}
		case "message_delta":
			thinking.stop()
			if delta := envelope.Delta; delta != nil && delta.StopReason != "" {
				rawStopReason = strings.ToLower(strings.TrimSpace(delta.StopReason))
			}
			if envelope.Usage != nil {
				if envelope.Usage.OutputTokens > 0 {
					usage.CompletionTokens = envelope.Usage.OutputTokens
				}
				u := envelope.Usage
				mergeInput(u.InputTokens, u.CacheReadInputTokens, u.CacheCreationInputTokens)
			}
		case "message_stop":
			if rawStopReason == "" {
				rawStopReason = strings.ToLower(strings.TrimSpace(envelope.StopReason))
			}
			return emitDone()
		case "error":
			if envelope.Error != nil {
				return envelope.Error.failure("Anthropic 返回未知错误")
			}
			return errors.New("Anthropic 返回未知错误")
		}
		return nil
	}

	flush := func() error {
		if len(dataLines) == 0 {
			eventName = ""
			return nil
		}
		if err := dispatch(eventName, strings.Join(dataLines, "\n")); err != nil {
			return err
		}
		eventName = ""
		dataLines = dataLines[:0]
		return nil
	}

	for scanner.Scan() {
		line := scanner.Text()
		switch {
		case line == "":
			if err := flush(); err != nil {
				if errors.Is(err, errAnthropicDone) {
					return nil
				}
				return err
			}
		case strings.HasPrefix(line, "event:"):
			eventName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if err := flush(); err != nil {
		if errors.Is(err, errAnthropicDone) {
			return nil
		}
		return err
	}
	// 静默截断守卫：Anthropic 正常结束必有 message_stop；流提前关闭时半截内容
	// 不能当完整结果落盘（thinking signature 也必然不完整，重发才有意义）。
	return fmt.Errorf("%w：流结束但没有终止事件（message_stop），生成可能不完整。可直接重试", ErrStreamTruncated)
}

// ===== 流结束原因与错误文本 =====
// aiFinishReason：把三家协议的结束原因归一成前端认识的三档：
// tool（有工具调用）/ length（输出预算打满，内容被砍断）/ stop（其余）。
// length 必须原样保留——归一成 stop 会让「被截断」与「模型写完了」在界面上无法区分，用户只看到话说到一半（定位案例：hy4-flash-free 停在 SVG 围栏前）。
func aiFinishReason(reason string) string {
	switch strings.ToLower(strings.TrimSpace(reason)) {
	case "tool_calls", "tool_use", "function_call":
		return "tool"
	case "length", "max_tokens", "max_output_tokens", "model_context_window_exceeded":
		return "length"
	default:
		return "stop"
	}
}

// 三种协议都可能只在 code/type 上标明临时故障。兼容网关的 code 可为字符串或数字。
type streamAPIError struct {
	Type    string          `json:"type"`
	Code    json.RawMessage `json:"code"`
	Message string          `json:"message"`
}

// 明确的业务错误优先于网关附带的文案，避免因提示里提及 HTTP 500 而重放。
type permanentStreamError struct{ error }

func (e streamAPIError) failure(fallback string) error {
	err := e.streamError(fallback)
	if code := e.failureCode(); code != "" {
		return &terminalFailure{error: err, code: code}
	}
	return err
}

func (e streamAPIError) streamError(fallback string) error {
	message := cmp.Or(strings.TrimSpace(e.Message), fallback)
	code := strings.Trim(strings.ToLower(string(e.Code)), `"`)
	transient := false
	for _, kind := range []string{code, strings.ToLower(e.Type)} {
		switch kind {
		case "invalid_request_error", "authentication_error", "permission_error", "invalid_api_key",
			"insufficient_quota", "billing_error", "context_length_exceeded", "content_filter",
			"400", "401", "403", "404", "413", "422", "429", "rate_limit_error", "rate_limit_exceeded":
			return permanentStreamError{errors.New(message)}
		case "server_error", "internal_server_error", "overloaded_error", "server_is_overloaded",
			"bad_gateway", "service_unavailable", "gateway_timeout", "request_timeout", "408",
			"econnreset", "econnaborted", "etimedout", "epipe", "und_err_socket", "und_err_body_timeout":
			transient = true
		default:
			if status, err := strconv.Atoi(kind); err == nil && status >= 500 && status < 600 {
				transient = true
			}
		}
	}
	if transient {
		return fmt.Errorf("%w：%s", ErrStreamUpstreamError, message)
	}
	return errors.New(message)
}

// Go 的 HTTP/2 错误类型在 internal 包内。只匹配连接丢失、对端拒流或中途终止。
var streamHTTP2Disconnect = regexp.MustCompile(
	`(?i)http2: (?:client connection lost|client conn is closed|server sent GOAWAY and closed the connection)\b` +
		`|stream error: stream ID \d+; (?:REFUSED_STREAM|INTERNAL_ERROR|CANCEL|NO_ERROR)\b` +
		`|^(?:http2: )?connection error: INTERNAL_ERROR\b`)

// 代理转述上游 socket 错误时可能只保留文本。避免用 timeout、cancel、EOF 等单词做宽匹配。
var streamSocketFailure = regexp.MustCompile(
	`\b(?:econnreset|econnaborted|etimedout|epipe|enetreset|enetunreach|ehostunreach|und_err_socket|und_err_body_timeout)\b` +
		`|\b(?:socket hang up|upstream connect error or disconnect/reset|upstream request timeout|connection timed out|network is unreachable|no route to host)\b` +
		`|\b(?:read|write) tcp [^\r\n]+: (?:i/o timeout|eof)$`)

// aiStreamUpstreamRe 识别「流内 error 事件文案是网关/上游故障」的特征：
// error code: 5xx、[502]、HTTP 502 / status: 5xx、502 Bad Gateway 这类。
// 只认带状态码数字或 5xx 习惯用语的形态，避免把「额度不足」「内容过滤」这类
// 模型业务错误误判成可重试的传输故障。
var aiStreamUpstreamRe = regexp.MustCompile(
	`(?i)\b(?:error[ _-]?code|http(?:/\d(?:\.\d)?)?|status(?:[ _-]?code)?)\s*[:=]?\s*(?:5\d{2}|408)\b` +
		`|\[\s*(?:5\d{2}|408)\s*\]|\b408 request time-?out\b` +
		`|\b5\d{2}\s+(?:bad gateway|internal server error|service unavailable|gateway time-?out)`)

// aiStreamErrorText 把「流中途被断开」翻成用户能看懂的文案。网关/代理在长生成中掐断 SSE 时，Go 只返回 io.ErrUnexpectedEOF（chunked 流缺终止块），原文冒到界面既看不出是网络问题，也给不出下一步。解析失败、业务错误体等已有明确文本的照原样返回。
//
// 另一条路径：流已正常开启但网关在流中途发了 error 事件（如 502），HTTP 状态码层面的重试循环够不着——这里按文案特征包装成 ErrStreamUpstreamError，让前端整轮自动重发，而不是把「Streaming response failed: [502]」摆给用户手动点继续。
func aiStreamErrorText(err error) error {
	if err == nil {
		return nil
	}
	if tool, ok := err.(*InterruptedToolError); ok {
		return &InterruptedToolError{aiStreamErrorText(tool.Unwrap())}
	}
	if failure, ok := err.(*terminalFailure); ok {
		return &terminalFailure{error: aiStreamErrorText(failure.error), code: failure.code, after: failure.after}
	}
	if _, permanent := err.(permanentStreamError); permanent || errors.Is(err, ErrStreamUpstreamError) || errors.Is(err, ErrStreamTruncated) {
		return err
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ErrIdleTimeout) {
		return err
	}
	lower := strings.ToLower(err.Error())
	// 已进入响应体读取，HTTP 发包重试不再接管。失去 errno 的网关错误只匹配明确的读超时。
	var netErr net.Error
	if isSocketTimeout(err) || (errors.As(err, &netErr) && netErr.Timeout()) ||
		(strings.Contains(lower, "wsarecv:") && strings.Contains(lower, "did not properly respond after a period of time")) {
		return fmt.Errorf("%w：读取模型响应时网络超时，请稍后重试", ErrStreamTruncated)
	}
	if errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) || strings.Contains(lower, "unexpected eof") {
		return fmt.Errorf("%w：通常是网关或代理在长生成中超时、掐断了连接，本轮已生成的内容可能不完整。可直接重试；大段改动建议拆成多次小改动", ErrStreamTruncated)
	}
	// 断流的第三种形态：连接被掐在一条 JSON 数据块中间，bufio 把最后的不完整行当
	// 整块交上来，json.Unmarshal 报「unexpected end of JSON input」。这不是网关发
	// 了坏数据（真坏数据报的是 invalid character 之类），同样可整轮重发。
	if strings.Contains(lower, "unexpected end of json input") {
		return fmt.Errorf("%w：流在数据块中间被网关掐断（最后一条不完整），本轮已生成的内容可能不完整。可直接重试", ErrStreamTruncated)
	}
	// 同一条缝的另外几种断法：流中途连接被重置 / 管道断裂（网关崩溃、LB 掐长连接
	// 常见）。优先按 errno 判定——Windows 的 WSAECONNRESET 文案是「An existing
	// connection was forcibly closed by the remote host」，里面根本没有
	// "connection reset" 字样，纯文案匹配会漏；errno 链断了（如中途被转成字符串）
	// 再兜一层文案匹配。
	if isNetworkDown(err) || isConnReset(err) || errors.Is(err, net.ErrClosed) ||
		streamHTTP2Disconnect.MatchString(lower) || streamSocketFailure.MatchString(lower) ||
		strings.Contains(lower, "connection reset") || strings.Contains(lower, "broken pipe") ||
		strings.Contains(lower, "connection aborted") || strings.Contains(lower, "software caused connection abort") ||
		strings.Contains(lower, "established connection was aborted by the software") ||
		strings.Contains(lower, "specified network name is no longer available") ||
		strings.Contains(lower, "use of closed network connection") ||
		strings.Contains(lower, "forcibly closed by the remote host") {
		return fmt.Errorf("%w：网络连接中断，本轮已生成的内容可能不完整。可直接重试", ErrStreamTruncated)
	}
	// 有些网关仅转述这一句，不带状态码。只匹配整句，避免吞掉后附的参数或鉴权原因。
	if strings.TrimSpace(lower) == "upstream request failed" || aiStreamUpstreamRe.MatchString(err.Error()) {
		return fmt.Errorf("%w：%s", ErrStreamUpstreamError, err.Error())
	}
	return err
}

func StatusErrorText(resp *http.Response) string {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, aiErrorBodyLimit))
	text := strings.TrimSpace(string(body))
	var envelope struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if text != "" && json.Unmarshal([]byte(text), &envelope) == nil && strings.TrimSpace(envelope.Error.Message) != "" {
		text = strings.TrimSpace(envelope.Error.Message)
	}
	if text == "" {
		text = http.StatusText(resp.StatusCode)
	}
	runes := []rune(text)
	if len(runes) > aiErrorTextLimit {
		text = string(runes[:aiErrorTextLimit]) + "…"
	}
	return fmt.Sprintf("AI 接口返回 HTTP %d：%s", resp.StatusCode, text)
}

// ===== HTTP 客户端与代理 =====
func BaseHost(baseURL string) string {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil {
		return ""
	}
	return u.Host
}

func NewHTTPClient(cfg Config) (*http.Client, error) {
	proxy, err := aiProxyFunc(cfg.Proxy)
	if err != nil {
		return nil, err
	}
	return &http.Client{Transport: newAIHTTPTransport(proxy)}, nil
}

// 代理按请求解析，重定向继承该请求的设置。net/http 按实际代理和目标地址管理连接。
type chatProxyKey struct{}

func chatRequestProxy(req *http.Request) (*url.URL, error) {
	proxy, ok := req.Context().Value(chatProxyKey{}).(func(*http.Request) (*url.URL, error))
	if !ok {
		return nil, errors.New("AI 请求缺少代理配置")
	}
	if proxy == nil {
		return nil, nil
	}
	return proxy(req)
}

func newAIHTTPTransport(proxy func(*http.Request) (*url.URL, error)) *http.Transport {
	dialer := &net.Dialer{Timeout: aiDialTimeout, KeepAlive: 30 * time.Second}
	return &http.Transport{
		Proxy:                 proxy,
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          32,
		MaxIdleConnsPerHost:   4,
		TLSHandshakeTimeout:   aiDialTimeout,
		ExpectContinueTimeout: time.Second,
		IdleConnTimeout:       90 * time.Second,
	}
}

func aiProxyFunc(mode string) (func(*http.Request) (*url.URL, error), error) {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "", "system":
		return SystemProxy(), nil
	case "direct", "none", "off":
		return nil, nil
	default:
		u, err := url.Parse(mode)
		if err != nil || u.Scheme == "" || u.Host == "" {
			return nil, fmt.Errorf("代理地址无效：%s", mode)
		}
		switch strings.ToLower(u.Scheme) {
		case "http", "https", "socks5":
		default:
			return nil, fmt.Errorf("代理仅支持 http/https/socks5：%s", mode)
		}
		return http.ProxyURL(u), nil
	}
}

// aiSystemProxyResolver 把 Windows Internet Settings 的 ProxyServer/ProxyOverride
// 转成 Transport 的 Proxy 回调。ProxyServer 支持 "host:port" 与
// "http=host:port;https=host:port;socks=host:port" 两种形式。
func aiSystemProxyResolver(server, override string) func(*http.Request) (*url.URL, error) {
	server = strings.TrimSpace(server)
	if server == "" {
		return nil
	}
	return func(req *http.Request) (*url.URL, error) {
		host := req.URL.Hostname()
		if aiProxyBypassed(host, override) {
			return nil, nil
		}
		raw := aiProxyServerForScheme(server, req.URL.Scheme)
		if raw == "" {
			return nil, nil
		}
		u, err := url.Parse(raw)
		if err != nil || u.Host == "" {
			return nil, nil
		}
		return u, nil
	}
}

func aiProxyServerForScheme(server, scheme string) string {
	server = strings.TrimSpace(server)
	if server == "" {
		return ""
	}
	scheme = strings.ToLower(scheme)
	if !strings.Contains(server, "=") {
		return aiProxyURLWithScheme(server, "http")
	}

	entries := map[string]string{}
	for _, part := range strings.Split(server, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		key, value, ok := strings.Cut(part, "=")
		if !ok {
			if len(entries) == 0 {
				entries["http"] = part
			}
			continue
		}
		entries[strings.ToLower(strings.TrimSpace(key))] = strings.TrimSpace(value)
	}
	// ProxyServer 的 key 是「用于哪种请求」，代理本身默认走 HTTP 协议；
	// 只有 socks 项才用 socks5://。
	if value := entries[scheme]; value != "" {
		return aiProxyURLWithScheme(value, "http")
	}
	if value := entries["http"]; value != "" {
		return aiProxyURLWithScheme(value, "http")
	}
	if value := entries["socks"]; value != "" {
		return aiProxyURLWithScheme(value, "socks5")
	}
	if value := entries["socks5"]; value != "" {
		return aiProxyURLWithScheme(value, "socks5")
	}
	for _, value := range entries {
		return aiProxyURLWithScheme(value, "http")
	}
	return ""
}

func aiProxyURLWithScheme(server, scheme string) string {
	server = strings.TrimSpace(server)
	if server == "" {
		return ""
	}
	if strings.Contains(server, "://") {
		return server
	}
	return scheme + "://" + server
}

func aiProxyBypassed(host, override string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	if host == "" || strings.TrimSpace(override) == "" {
		return false
	}
	for _, raw := range strings.FieldsFunc(override, func(r rune) bool { return r == ';' || r == ',' }) {
		pattern := strings.ToLower(strings.TrimSpace(raw))
		if pattern == "" {
			continue
		}
		if pattern == "*" {
			return true
		}
		if pattern == "<local>" {
			if host == "localhost" || host == "127.0.0.1" || host == "::1" || !strings.Contains(host, ".") {
				return true
			}
			continue
		}
		if matched, err := path.Match(pattern, host); err == nil && matched {
			return true
		}
		if host == pattern || strings.HasSuffix(host, "."+pattern) {
			return true
		}
	}
	return false
}

// aiModelsTimeout 模型列表/连通性测试的单次上限：端点无响应时必须能回错误。
const aiModelsTimeout = 20 * time.Second

// ===== 模型列表 =====
func (t *Transport) ListModels(client *http.Client, cfg Config) ([]string, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	// 必须带 ctx + 超时：client 本身没有 Timeout，端点挂起时绑定调用会永久卡死
	//（前端界面一直停在「测试中…」）。
	ctx, cancel := context.WithTimeout(context.Background(), aiModelsTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, aiOpenAIModelsURL(base), nil)
	if err != nil {
		return nil, err
	}
	if err := t.ApplyHeaders(req, cfg, ProviderOpenAI, false); err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("获取模型列表失败：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errors.New(StatusErrorText(resp))
	}
	var payload struct {
		Data []struct {
			Id string `json:"id"`
		} `json:"data"`
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("解析模型列表失败：%w", err)
	}
	models := make([]string, 0, len(payload.Data))
	for _, item := range payload.Data {
		if id := strings.TrimSpace(item.Id); id != "" {
			models = append(models, id)
		}
		if len(models) >= aiMaxModels {
			break
		}
	}
	if len(models) == 0 {
		return nil, errors.New("接口未返回模型列表")
	}
	sort.Strings(models)
	return models, nil
}

// ===== 流分块与计时类型 =====
// aiChatTimings 是 llama.cpp 系服务（llama-server / LM Studio / 兼容实现）在流末块附带的
// 引擎自报计时：cache_n = 从提示缓存复用的 token，prompt_n = 本次真正预填充的 token，
// predicted_n = 生成的 token。老版本即便收下 stream_options 也可能只在 timings 里给数字，
// 所以拿它当 usage 的兜底来源，别让本地模型的速度统计永远是「—」。
type aiChatTimings struct {
	CacheN     int `json:"cache_n"`
	PromptN    int `json:"prompt_n"`
	PredictedN int `json:"predicted_n"`
}

// aiMergeTimings 用 timings 补齐 usage 里缺的字段（已有值不覆盖），最后补 total。
func aiMergeTimings(usage *aiUsage, timings *aiChatTimings) {
	if usage == nil || timings == nil {
		return
	}
	if usage.CachedTokens <= 0 && timings.CacheN > 0 {
		usage.CachedTokens = timings.CacheN
	}
	if usage.PromptTokens <= 0 && (timings.PromptN > 0 || timings.CacheN > 0) {
		usage.PromptTokens = timings.PromptN + timings.CacheN
	}
	if usage.CompletionTokens <= 0 && timings.PredictedN > 0 {
		usage.CompletionTokens = timings.PredictedN
	}
	if usage.TotalTokens <= 0 {
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	}
}

type openAIChoiceDelta struct {
	Content          string                `json:"content"`
	Refusal          string                `json:"refusal"`
	ReasoningContent string                `json:"reasoning_content"`
	Reasoning        string                `json:"reasoning"`
	ToolCalls        []openAIToolCallDelta `json:"tool_calls"`
	FunctionCall     *openAIFunctionDelta  `json:"function_call"`
}

type openAIStreamChunk struct {
	Choices []struct {
		Index        int                `json:"index"`
		Delta        openAIChoiceDelta  `json:"delta"`
		Message      *openAIChoiceDelta `json:"message"`
		FinishReason *string            `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		PromptTokens         int `json:"prompt_tokens"`
		CompletionTokens     int `json:"completion_tokens"`
		TotalTokens          int `json:"total_tokens"`
		PromptCacheHitTokens int `json:"prompt_cache_hit_tokens"`
		PromptTokensDetails  *struct {
			CachedTokens int `json:"cached_tokens"`
		} `json:"prompt_tokens_details"`
		CompletionTokensDetails *struct {
			ReasoningTokens int `json:"reasoning_tokens"`
		} `json:"completion_tokens_details"`
	} `json:"usage"`
	Timings *aiChatTimings  `json:"timings"`
	Error   *streamAPIError `json:"error"`
}

type openAIFunctionDelta struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type openAIToolCallDelta struct {
	Index    *int                `json:"index"`
	Id       string              `json:"id"`
	Type     string              `json:"type"`
	Function openAIFunctionDelta `json:"function"`
}

// argumentsText 取字符串形式的参数增量；个别网关直接发对象，原样返回 JSON 文本。
func (call openAIToolCallDelta) argumentsText() string {
	if len(call.Function.Arguments) == 0 {
		return ""
	}
	var text string
	if err := json.Unmarshal(call.Function.Arguments, &text); err == nil {
		return text
	}
	return string(call.Function.Arguments)
}

type anthropicStreamChunk struct {
	StopReason string `json:"stop_reason"`
	Type       string `json:"type"`
	Index      int    `json:"index"`
	Message    *struct {
		Usage struct {
			InputTokens              int `json:"input_tokens"`
			CacheReadInputTokens     int `json:"cache_read_input_tokens"`
			CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	} `json:"message"`
	ContentBlock *struct {
		Input     json.RawMessage `json:"input"`
		Type      string          `json:"type"`
		Text      string          `json:"text"`
		Thinking  string          `json:"thinking"`
		Signature string          `json:"signature"`
		Id        string          `json:"id"`
		Name      string          `json:"name"`
	} `json:"content_block"`
	Delta *struct {
		Type        string `json:"type"`
		Text        string `json:"text"`
		Thinking    string `json:"thinking"`
		Signature   string `json:"signature"`
		PartialJson string `json:"partial_json"`
		StopReason  string `json:"stop_reason"`
	} `json:"delta"`
	Usage *struct {
		InputTokens              int `json:"input_tokens"`
		OutputTokens             int `json:"output_tokens"`
		CacheReadInputTokens     int `json:"cache_read_input_tokens"`
		CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
	} `json:"usage"`
	Error *streamAPIError `json:"error"`
}
