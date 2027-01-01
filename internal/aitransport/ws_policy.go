package aitransport

// ws_policy.go：握手失败与业务帧不确定性分开处理。冷却仅针对路由，不保存凭据或服务器文本。
// 只有尚未写入业务帧或网关明确拒绝协议时才可切到 HTTP；后者必须重新计算限流名额。
import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

const wsTryAgainLater = 1013

type wsCooldownEntry struct {
	until time.Time
	delay time.Duration
}

type wsCooldown struct {
	mu      sync.Mutex
	entries map[string]wsCooldownEntry
}

func (c *wsCooldown) active(key string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return time.Now().Before(c.entries[key].until)
}

func (c *wsCooldown) mark(key string) time.Duration {
	// 原有能力协商（握手不支持、仅全量）仍只缓存一分钟，不因探测而递增。
	return c.record(key, time.Now(), 0)
}

// 初始时长为零表示固定的能力协商冷却。断线按对应起点退避，成功或长期未用后重置。
func (c *wsCooldown) record(key string, now time.Time, initial time.Duration) time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]wsCooldownEntry)
	}
	prev, exists := c.entries[key]
	if now.Before(prev.until) {
		// 并发失败只计一次；1013 可把已有的短窗口升到 5 分钟，不反复续期。
		if initial > time.Minute && initial > prev.delay {
			c.entries[key] = wsCooldownEntry{until: now.Add(initial), delay: initial}
			return initial
		}
		return prev.until.Sub(now)
	}
	if !exists && len(c.entries) >= 128 {
		var oldest string
		for k, entry := range c.entries {
			if oldest == "" || entry.until.Before(c.entries[oldest].until) {
				oldest = k
			}
		}
		delete(c.entries, oldest)
	}
	delay := max(initial, time.Minute)
	if initial > 0 && prev.delay > 0 && now.Sub(prev.until) < 30*time.Minute {
		delay = min(max(delay, 2*prev.delay), 15*time.Minute)
	}
	entry := wsCooldownEntry{until: now.Add(delay)}
	if initial > 0 {
		entry.delay = delay
	}
	c.entries[key] = entry
	return delay
}

func (c *wsCooldown) succeeded(key string, started time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// 旧的并行请求迟到成功，不得解除后来发生的故障。
	if entry, ok := c.entries[key]; ok && !started.Before(entry.until) {
		delete(c.entries, key)
	}
}

// 只认写入后、任何生成事件前的结构化拒绝。不能从错误文案猜测是否允许重放。
func (w *wsTurn) refusal(ev responsesStreamEvent) error {
	code, param := ev.Code, ev.Param
	if ev.Error != nil {
		if len(code) == 0 {
			code = ev.Error.Code
		}
		if param == "" {
			param = ev.Error.Param
		}
	}
	var status int
	if len(ev.Status) > 0 && json.Unmarshal(ev.Status, &status) != nil {
		return errors.New("WebSocket 错误状态无效")
	}
	if status == 401 || status == 403 || status == 429 {
		w.rejectedCode = status
		return errors.New("WebSocket 请求被拒绝")
	}
	if status == 0 || status == 400 || status == 404 || status == 422 {
		switch string(code) {
		case `"previous_response_not_found"`, `"previous_response_id_not_found"`:
			return errWSStale
		case `"unsupported_parameter"`, `"unknown_parameter"`, `"unrecognized_parameter"`:
			if param == "previous_response_id" {
				return errWSFullOnly
			}
		case `"unsupported_previous_response_id"`, `"previous_response_id_not_supported"`:
			return errWSFullOnly
		case `"websocket_not_supported"`, `"unsupported_websocket"`, `"responses_not_supported"`:
			return errWSUnsupported
		}
	}
	return errors.New("WebSocket 请求被拒绝")
}

type wsNoReplay struct{ error }

func (e *wsNoReplay) Unwrap() error { return e.error }

func (w *wsTurn) rejected(code int, h http.Header) error {
	if code == 429 {
		aiRateLimiter.freezeUntil(rateKey(w.cfg), time.Now().Add(aiRetryDelay(0, h.Get("Retry-After"), code)))
	}
	err := statusFailure(&http.Response{StatusCode: code, Header: h}, nil, fmt.Sprintf("WebSocket 请求被拒绝：HTTP %d", code))
	if code == 403 {
		return &terminalFailure{error: err, code: "auth"}
	}
	return err
}

func (w *wsTurn) handshakeFailure(ctx context.Context, r *wsRoute, resp *http.Response, err error) (bool, error) {
	if ctx.Err() != nil || errors.Is(err, context.Canceled) {
		return true, context.Canceled
	}
	if resp != nil {
		switch resp.StatusCode {
		case 200, 400, 404, 405, 408, 426, 500, 501, 502, 503, 504:
		default:
			return true, w.rejected(resp.StatusCode, resp.Header)
		}
	} else if reason, retry := aiRequestErrorReason(err); !retry || reason == "代理连接失败" {
		return true, configFailure(errors.New("WebSocket " + reason))
	}
	w.t.wsCooldown.mark(r.cooldown)
	w.t.logf("info", "AI 传输：HTTP SSE（WebSocket 握手未完成或连接池繁忙）")
	return false, nil
}

// 只传递定长分类及数字关闭码。原错误、关闭理由和最后收到的事件内容均不能进日志。
func (w *wsTurn) disconnected(phase string, err error) error {
	w.phase, w.fault, w.closeCode = phase, "io_error", 0
	var diagnostic interface{ SocketDiagnostic() (string, int) }
	switch {
	case errors.As(err, &diagnostic):
		w.fault, w.closeCode = diagnostic.SocketDiagnostic()
	case errors.Is(err, io.ErrUnexpectedEOF):
		w.fault = "unexpected_eof"
	case errors.Is(err, io.EOF):
		w.fault = "eof"
	case errors.Is(err, context.DeadlineExceeded):
		w.fault = "timeout"
	case errors.Is(err, context.Canceled):
		w.fault = "canceled"
	}
	w.closeClass = "none"
	if w.fault == "peer_close" && w.closeCode == wsTryAgainLater {
		w.closeClass = "unknown"
		var detail interface{ SocketCloseClass() string }
		if errors.As(err, &detail) {
			switch class := detail.SocketCloseClass(); class {
			case "no_available_account", "upstream_connect_timeout":
				w.closeClass = class
			}
		}
	}
	return errWSDisconnected
}

func (w *wsTurn) noteDisconnect(ctx context.Context, r *wsRoute, delta bool) {
	level := "warn"
	switch {
	case errors.Is(context.Cause(ctx), ErrIdleTimeout):
		w.fault = "idle_timeout"
	case ctx.Err() != nil:
		w.fault = "canceled"
		level = "info"
	}
	// created、keepalive 不是有效输出。收到正文、思考或工具后沿用原断流策略。
	if w.fault != "canceled" && !w.text && !w.tool && w.thought.Len() == 0 {
		initial := time.Minute
		if w.fault == "peer_close" && w.closeCode == wsTryAgainLater {
			initial = 5 * time.Minute
		}
		w.cooldownDelay = w.t.wsCooldown.record(r.cooldown, time.Now(), initial)
	}
	w.t.logf(level, "AI 传输：WS 断开 phase=%s reason=%s closeCode=%d created=%t thinking=%t text=%t tool=%t reused=%t delta=%t cooldown=%s closeClass=%s",
		w.phase, w.fault, w.closeCode, w.created, w.thought.Len() > 0, w.text, w.tool, w.lease.Reused(), delta, w.cooldownDelay.Round(time.Second), w.closeClass)
}

func (w *wsTurn) streamFailure(ctx context.Context, err error) error {
	var tool *InterruptedToolError
	if errors.As(err, &tool) || w.tool {
		return &wsNoReplay{&InterruptedToolError{errors.New("WebSocket 工具输出未完成，已阻止自动重发")}}
	}
	if w.cfg.WSPurpose == "chat" && w.text && errors.Is(err, errWSDisconnected) && (ctx.Err() == nil || errors.Is(context.Cause(ctx), ErrIdleTimeout)) {
		return fmt.Errorf("%w：WebSocket 正文中断", ErrStreamTruncated)
	}
	if w.rejectedCode != 0 && !w.started {
		return w.rejected(w.rejectedCode, nil)
	}
	if errors.Is(err, errWSDisconnected) {
		if w.cooldownDelay > 0 {
			if w.fault == "peer_close" && w.closeCode == wsTryAgainLater {
				remaining := fmt.Sprintf("%d 分钟", w.cooldownDelay/time.Minute)
				if w.cooldownDelay%time.Minute != 0 {
					remaining = fmt.Sprintf("%d 秒", (w.cooldownDelay+time.Second-1)/time.Second)
				}
				message := "服务端暂时无法处理 WebSocket 请求"
				switch w.closeClass {
				case "no_available_account":
					message = "网关没有可用的 WebSocket 上游账号"
				case "upstream_connect_timeout":
					message = "网关连接上游 WebSocket 超时"
				}
				return &wsNoReplay{fmt.Errorf("%s（1013）。本次未自动重发，接下来 %s内手动重试将使用 HTTP。", message, remaining)}
			}
			return &wsNoReplay{errors.New("WebSocket 连接中断，未收到模型输出。为避免重复计费，本次未自动重发。冷却期间手动重试将使用 HTTP。")}
		}
		return &wsNoReplay{errors.New("WebSocket 请求是否完成未知，已阻止自动重发")}
	}
	// 不透传网关原文，避免把回显的响应 ID、请求参数写到应用日志。
	return &wsNoReplay{errors.New("WebSocket 响应异常，未自动重发")}
}
