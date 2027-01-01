package aitransport

// responses_events.go：统一的 Responses 事件状态机。只有 SSE 允许额外的 [DONE] 信号，
// WS 必须读到协议终态；两条路径共享输出去重、思考耗时、工具完整性与用量判定。
import (
	"errors"
	"fmt"
)

func consumeResponses(id string, emit Emitter, touch func(), next func() (responsesStreamEvent, bool, error)) (err error) {
	var thinking streamThinkTime
	emit = thinking.wrap(streamProgressEmitter(emit, touch))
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

	for {
		ev, done, readErr := next()
		if readErr != nil {
			return readErr
		}
		if done {
			return emitDone()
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
}
