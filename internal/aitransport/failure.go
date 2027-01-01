package aitransport

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// 只附加终态提示，不重写错误文案或改变 errors.Is/As 的重试判定。
type terminalFailure struct {
	error
	code  string
	after *int64
}

func (e *terminalFailure) Unwrap() error { return e.error }

func configFailure(err error) error { return &terminalFailure{error: err, code: "invalid_config"} }

// NewErrorPayload 只用于主会话终态；旧的 Retryable 和工具状态仍由调用方决定。
func NewErrorPayload(id string, err error) ErrorPayload {
	p := ErrorPayload{Id: id, Message: err.Error()}
	var uncertain *wsNoReplay
	if errors.As(err, &uncertain) {
		p.NoReplay = true
		p.FailureKind = "fatal"
		p.FailureCode = "ws_no_replay"
		return p
	}
	var failure *terminalFailure
	if errors.As(err, &failure) {
		p.FailureCode, p.RetryAfterMs = failure.code, failure.after
	}
	if p.FailureCode == "" {
		var ne net.Error
		switch {
		case errors.Is(err, ErrIdleTimeout), errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
			p.FailureCode = "timeout"
		case errors.Is(err, ErrStreamTruncated):
			p.FailureCode = "stream_truncated"
		case errors.Is(err, ErrStreamUpstreamError):
			p.FailureCode = "upstream"
		case ne != nil, errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
			p.FailureCode = "network"
		}
	}
	switch p.FailureCode {
	case "auth", "invalid_config", "hard_quota":
		p.FailureKind = "fatal"
	case "network", "timeout", "rate_limit", "server_error", "stream_truncated", "upstream":
		p.FailureKind = "transient"
	}
	return p
}

// 只认明确的结构化标识；不从自由文本、普通 400/404 或 quota 字样猜测永久故障。
func (e streamAPIError) failureCode() string {
	for _, key := range []string{strings.Trim(strings.ToLower(string(e.Code)), `"`), strings.ToLower(e.Type)} {
		switch key {
		case "authentication_error", "invalid_api_key", "invalid_token", "permission_error", "401", "403":
			return "auth"
		case "model_not_found", "invalid_model", "invalid_configuration":
			return "invalid_config"
		case "insufficient_quota", "billing_hard_limit_reached", "insufficient_balance", "insufficient_credits":
			return "hard_quota"
		case "rate_limit_error", "rate_limit_exceeded", "429":
			return "rate_limit"
		}
	}
	return ""
}

func statusFailure(resp *http.Response, body []byte, message string) error {
	var envelope struct {
		streamAPIError
		Error *streamAPIError `json:"error"`
	}
	var code string
	if json.Unmarshal(body, &envelope) == nil {
		if envelope.Error != nil {
			code = envelope.Error.failureCode()
		} else {
			code = envelope.failureCode()
		}
	}
	switch status := resp.StatusCode; {
	case status == 401 || status == 407:
		code = "auth"
	case status == 408:
		code = "timeout"
	case status >= 500 && status < 600:
		code = "server_error"
	case status == 429 && code == "":
		code = "rate_limit"
	}
	return &terminalFailure{error: errors.New(message), code: code, after: serverWait(resp.Header.Get("Retry-After"))}
}

// 只读取最终响应，不把本地指数退避或较早尝试的等待值当成服务端建议。
func serverWait(raw string) *int64 {
	v := strings.TrimSpace(raw)
	var ms int64
	if seconds, err := strconv.ParseFloat(v, 64); err == nil && seconds >= 0 && seconds <= aiRetryAfterMax.Seconds() {
		ms = int64(seconds * 1000)
	} else if at, err := http.ParseTime(v); err == nil {
		d := max(time.Until(at), 0)
		if d > aiRetryAfterMax {
			return nil
		}
		ms = d.Milliseconds()
	} else {
		return nil
	}
	return &ms
}
