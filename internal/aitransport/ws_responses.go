package aitransport

// ws_responses.go：一次正式推理只租用一条连接，帧的投递状态和恢复决策在同一个调用栈内。
// 已确认过期的增量检查点可原地全量补发一次；写入不确定时绝不切到 HTTP 重放。
import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

var errWSDisconnected = errors.New("WebSocket 已断开")
var errWSStale = errors.New("WebSocket 检查点已过期")
var errWSFullOnly = errors.New("网关不支持增量输入")
var errWSUnsupported = errors.New("网关不支持 Responses WebSocket")

const wsMaxFrame = 32 << 20

type wsTurn struct {
	t                   *Transport
	cfg                 Config
	id                  string
	emit                Emitter
	touch               func()
	budget              *queueBudget
	retries             int
	slotTaken           bool
	turnRoute           string
	lease               WSLease
	started, text, tool bool
	created             bool
	phase, fault        string
	closeCode           int
	closeClass          string
	cooldownDelay       time.Duration
	rejectedCode        int
	terminal            responsesStreamEvent
	startedAt           time.Time
	first, body         time.Duration
	thought             strings.Builder
}

func (w *wsTurn) takeSlot(ctx context.Context) error {
	err := acquireSlot(ctx, w.cfg, w.id, w.emit, w.touch, w.budget)
	w.slotTaken = err == nil
	return err
}

func (w *wsTurn) try(ctx context.Context, messages []Message, tools []ToolDef) (bool, error) {
	r, err := w.route(ctx, messages, tools)
	if err != nil {
		return true, err
	}
	if r == nil {
		w.t.logf("info", "AI 传输：HTTP SSE（本轮不兼容）")
		return false, nil
	}
	if w.t.wsCooldown.active(r.cooldown) {
		w.t.logf("info", "AI 传输：HTTP SSE（WS 路由冷却中）")
		return false, nil
	}
	if len(r.thoughts) > 0 && w.t.deps.HasSocket != nil && !w.t.deps.HasSocket(r.key) {
		w.t.logf("info", "AI 传输：HTTP SSE（无可续接的思考历史）")
		return false, nil
	}
	if err = w.takeSlot(ctx); err != nil {
		return true, err
	}
	w.startedAt = time.Now()
	lease, resp, err := w.t.deps.AcquireSocket(r.request, r.transport, r.key, r.idle, wsMaxFrame)
	if err != nil {
		return w.handshakeFailure(ctx, r, resp, err)
	}
	w.lease = lease
	var keep bool
	var checkpoint *wsCheckpoint
	defer func() { lease.Release(keep && ctx.Err() == nil, checkpoint) }()
	if w.turnRoute != "" && !lease.Reused() && resp != nil && resp.StatusCode == http.StatusSwitchingProtocols {
		w.t.wsV2.learn(w.turnRoute, resp.Header.Get(wsTurnStateHeader))
	}
	dialTime := time.Since(w.startedAt)
	state := lease.State()
	if !lease.Reused() || w.t.wsFullOnly.active(r.cooldown) {
		state = nil
	}
	frame, delta, err := r.frame(state)
	if err != nil {
		return true, configFailure(err)
	}
	if frame == nil || len(frame) > wsMaxFrame {
		w.t.logf("info", "AI 传输：HTTP SSE（历史思考需要原协议或 WS 帧超限）")
		return false, nil
	}
	batcher := newAIChunkBatcher(w.id, w.emit)
	defer batcher.flushNow()
	contracts := newToolContracts("responses", r.payload)
	reusable := !w.cfg.PredictSourceFragile && ProviderOf(w.cfg) == ProviderResponses
	reused := lease.Reused()
	for {
		if ctx.Err() != nil {
			return true, ctx.Err()
		}
		deliver := wireEmitter(batcher, contracts, http.StatusSwitchingProtocols, reusable, wsMetrics(delta, reused, len(frame)))
		err = w.exchange(ctx, frame, deliver)
		w.t.logf("info", "AI 传输：WS reused=%t delta=%t bytes=%d acquire=%s first=%s text=%s", lease.Reused(), delta, len(frame), dialTime.Round(time.Millisecond), w.first.Round(time.Millisecond), w.body.Round(time.Millisecond))
		if err == nil {
			keep = w.terminal.Type == "response.completed" && ctx.Err() == nil
			if keep {
				w.t.wsCooldown.succeeded(r.cooldown, w.startedAt)
				if delta {
					w.t.wsFullOnly.succeeded(r.cooldown, w.startedAt)
				}
				checkpoint = r.checkpoint(w.terminal, w.thought.String())
			}
			return true, nil
		}
		if errors.Is(err, errWSDisconnected) {
			w.noteDisconnect(ctx, r, delta)
		}
		if ctx.Err() != nil && r.openCode {
			w.interrupt()
		}
		if w.started || ctx.Err() != nil {
			return true, w.streamFailure(ctx, err)
		}
		if errors.Is(err, errWSUnsupported) {
			w.t.wsCooldown.mark(r.cooldown)
			if w.retries <= 0 {
				return true, err
			}
			w.retries--
			w.slotTaken = false
			w.t.logf("info", "AI 传输：HTTP SSE（网关明确拒绝 WS 协议）")
			return false, nil
		}
		if !delta || !(errors.Is(err, errWSStale) || errors.Is(err, errWSFullOnly)) {
			return true, w.streamFailure(ctx, err)
		}
		// 失效 ID 不等同于缺少增量能力。通用网关反复用 not_found 表示不支持，短暂退回全量。
		if errors.Is(err, errWSFullOnly) || !r.openCode {
			w.t.wsFullOnly.mark(r.cooldown)
		}
		if w.retries <= 0 {
			return true, err
		}
		w.retries--
		frame, delta, err = r.frame(nil)
		if err == nil && frame == nil {
			// 服务端明确未接收增量，原协议才可完整重建历史。交还 HTTP 路径重新排队。
			w.slotTaken = false
			w.t.logf("info", "AI 传输：HTTP SSE（WS 检查点失效且历史包含思考）")
			return false, nil
		}
		if err != nil || len(frame) > wsMaxFrame {
			return true, errors.New("WebSocket 全量请求超限")
		}
		if err = w.takeSlot(ctx); err != nil {
			return true, err
		}
		w.touch()
	}
}

func (w *wsTurn) interrupt() {
	ctx, stop := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer stop()
	_ = w.lease.Write(ctx, []byte(`{"type":"response.interrupt"}`))
}

func (w *wsTurn) exchange(ctx context.Context, frame []byte, emit Emitter) error {
	deadline, cancel := context.WithTimeout(ctx, 30*time.Second)
	err := w.lease.Write(deadline, frame)
	cancel()
	if err != nil {
		return w.disconnected("write", err)
	}
	track := func(event string, payload any) {
		switch event {
		case EventChunk:
			if p, ok := payload.(ChunkPayload); ok && strings.TrimSpace(p.Delta) != "" {
				w.text = true
				if w.body == 0 {
					w.body = time.Since(w.startedAt)
				}
			}
		case EventThink:
			if p, ok := payload.(ChunkPayload); ok {
				w.thought.WriteString(p.Delta)
			}
		case EventToolCall:
			w.tool = true
		}
		if w.first == 0 && (event == EventThink || w.text || w.tool) {
			w.first = time.Since(w.startedAt)
		}
		emit(event, payload)
	}
	return consumeResponses(w.id, track, w.touch, func() (responsesStreamEvent, bool, error) {
		ev, err := w.next(ctx)
		return ev, false, err
	})
}

func (w *wsTurn) next(ctx context.Context) (responsesStreamEvent, error) {
	for {
		var ev responsesStreamEvent
		data, err := w.lease.Read(ctx)
		if err != nil || ctx.Err() != nil {
			return ev, w.disconnected("read", err)
		}
		if json.Unmarshal(data, &ev) != nil || ev.Type == "" {
			return ev, errors.New("WebSocket 事件格式无效")
		}
		if ev.Type == "keepalive" {
			continue
		}
		if ev.Type == "error" && !w.started {
			return ev, w.refusal(ev)
		}
		w.started = true
		if ev.Type == "response.metadata" && w.turnRoute != "" {
			w.t.wsV2.learnMetadata(w.turnRoute, data)
		}
		if ev.Type == "response.created" {
			w.created = true
		}
		if strings.HasPrefix(ev.Type, "response.function_call_arguments.") || ev.Item != nil && ev.Item.Type == "function_call" {
			w.tool = true
		}
		if ev.Type == "response.completed" || ev.Type == "response.incomplete" {
			if ev.Response == nil {
				return ev, errors.New("WebSocket 缺少终态响应")
			}
			w.terminal = ev
		}
		return ev, nil
	}
}
