package aitransport

// AI 流式增量合并：把思考/正文增量按时间窗合并后再发事件（toolcall/done/error 不过窗）。
// 批处理器结构体在 types.go（aiChunkBatcher）。

import (
	"time"
)

// 在 SSE 解析层计时，避免增量合并、WebView 调度和工具参数缓冲改变时间边界。
// 每次请求独立计时，交错的思考块分别累加。没有输出思考的请求不猜测用时。
type streamThinkTime struct {
	start time.Time
	total time.Duration
	seen  bool
}

func (c *streamThinkTime) stop() {
	if !c.start.IsZero() {
		c.total += time.Since(c.start)
		c.start = time.Time{}
	}
}

func (c *streamThinkTime) wrap(emit Emitter) Emitter {
	return func(event string, payload any) {
		switch event {
		case EventThink:
			if c.start.IsZero() {
				c.start = time.Now()
				c.seen = true
			}
		case EventChunk, EventToolCall:
			c.stop()
		case EventDone:
			c.stop()
			if p, ok := payload.(DonePayload); ok && c.seen {
				// 不足 1ms 也应显示为「<1 秒」，0 留给没有思考数据的请求。
				p.ThinkMs = max(1, c.total.Milliseconds())
				payload = p
			}
		}
		emit(event, payload)
	}
}

func newAIChunkBatcher(id string, emit Emitter) *aiChunkBatcher {
	return &aiChunkBatcher{id: id, emit: emit}
}

func (b *aiChunkBatcher) add(event, delta string) {
	if delta == "" {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if event == EventThink {
		b.think.WriteString(delta)
	} else {
		b.content.WriteString(delta)
	}
	if b.timer == nil {
		b.generation++
		generation := b.generation
		b.timer = time.AfterFunc(aiChunkBatchWindow, func() { b.flushTimer(generation) })
	}
}

func (b *aiChunkBatcher) flushTimer(generation uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.timer == nil || b.generation != generation {
		return
	}
	b.timer = nil
	b.flushLocked()
}

// flushLocked 在单个请求内串行投递，终态须等已取出的增量发送完毕。
func (b *aiChunkBatcher) flushLocked() {
	think := b.think.String()
	content := b.content.String()
	b.think.Reset()
	b.content.Reset()
	if think != "" {
		b.emit(EventThink, ChunkPayload{Id: b.id, Delta: think})
	}
	if content != "" {
		b.emit(EventChunk, ChunkPayload{Id: b.id, Delta: content})
	}
}

// flushNow 流结束前同步清空缓冲，done/error 随后发出，保证内容完整先于终态。
func (b *aiChunkBatcher) flushNow() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	b.flushLocked()
}

// send 立即投递非增量事件，与正在发送的增量共用同一把锁。
func (b *aiChunkBatcher) send(event string, payload any) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.emit(event, payload)
}

// ProviderKind 是一家服务商的协议形状；同一 BaseURL 下按协议分别构造与解码。
type ProviderKind int

const (
	ProviderOpenAI ProviderKind = iota
	ProviderAnthropic
	// OpenAI Responses API（/v1/responses）：input/tools/SSE 事件形状都与
	// chat/completions 不同，单独一套构造与解码，见 aiBuildResponsesBody /
	// streamResponsesSSE。认证仍走 Bearer，与 OpenAI 兼容端点一致。
	ProviderResponses
)
