package aitransport

import (
	"context"
	"errors"
	"net"
	"testing"
)

func TestNewErrorPayloadTerminalHints(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		kind string
		code string
	}{
		{"空闲超时仍可续跑", context.DeadlineExceeded, "transient", "timeout"},
		{"断流仍可续跑", ErrStreamTruncated, "transient", "stream_truncated"},
		{"临时网关仍可续跑", ErrStreamUpstreamError, "transient", "upstream"},
		{"网络错误仍可续跑", &net.DNSError{Err: "temporary", IsTemporary: true}, "transient", "network"},
		{"未知文本不猜永久失败", errors.New("quota 100"), "", ""},
		{"配置错误阻塞", configFailure(errors.New("bad url")), "fatal", "invalid_config"},
		{"仅明确鉴权码阻塞", &terminalFailure{error: errors.New("denied"), code: "auth"}, "fatal", "auth"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := NewErrorPayload("s1", tc.err)
			if got.Id != "s1" || got.Message != tc.err.Error() || got.FailureKind != tc.kind || got.FailureCode != tc.code {
				t.Fatalf("payload = %+v", got)
			}
			if got.Retryable {
				t.Fatal("终态提示不得改变本轮 Retryable")
			}
		})
	}
}

func TestErrorPayloadRetryAfterOnlyExplicitServerHint(t *testing.T) {
	if got := serverWait("1.5"); got == nil || *got != 1500 {
		t.Fatalf("seconds hint = %v", got)
	}
	for _, raw := range []string{"", "-1", "not-a-date", "999999999"} {
		if got := serverWait(raw); got != nil {
			t.Fatalf("invalid hint %q accepted: %v", raw, *got)
		}
	}
}
