package aichat

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"datalens/internal/aitransport"
)

func TestTerminalFailureMetadata(t *testing.T) {
	for _, tc := range []struct {
		status                    int
		body, kind, code, message string
	}{
		{429, `{"error":{"message":"slow"}}`, "transient", "rate_limit", "AI 接口返回 HTTP 429：slow"},
		{429, `{"error":{"code":"insufficient_quota","message":"empty"}}`, "fatal", "hard_quota", "AI 接口返回 HTTP 429：empty"},
		{503, "busy", "transient", "server_error", "AI 接口返回 HTTP 503：busy"},
		{401, "bad key", "fatal", "auth", "AI 接口返回 HTTP 401：bad key"},
		{400, "quota 500", "", "", "AI 接口返回 HTTP 400：quota 500"},
	} {
		t.Run(tc.message, func(t *testing.T) {
			events := make(chan aitransport.ErrorPayload, 1)
			chat := newTestChat(Deps{Emit: func(event string, p any) {
				if event == aitransport.EventError {
					events <- p.(aitransport.ErrorPayload)
				}
			}})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Retry-After", "1.25")
				w.WriteHeader(tc.status)
				w.Write([]byte(tc.body))
			}))
			defer server.Close()
			cfg := aitransport.Config{BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
			if err := chat.AISendChat(t.Name(), cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 0); err != nil {
				t.Fatal(err)
			}
			select {
			case p := <-events:
				if p.Retryable || p.Message != tc.message || p.FailureKind != tc.kind || p.FailureCode != tc.code || p.RetryAfterMs == nil || *p.RetryAfterMs != 1250 {
					t.Fatalf("unexpected payload: %+v", p)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("missing ai-error")
			}
		})
	}
}
