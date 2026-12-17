package aitransport

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

// 自定义推理映射（reasoningBody）进入最终请求体，但不允许覆盖请求骨架字段。
func TestAIChatRequestAppliesReasoningBody(t *testing.T) {
	cfg := Config{
		BaseURL:   "https://example.com/v1",
		APIKey:    "public",
		Model:     "demo",
		MaxTokens: 8,
		ReasoningBody: map[string]any{
			"reasoning_effort": "custom-high",
			"thinking":         map[string]any{"type": "enabled"},
			"model":            "hacked",
			"messages":         []any{},
			"stream":           false,
			"temperature":      0.99,
		},
	}
	req, err := testTransport().buildChatRequest(context.Background(), cfg, []Message{{Role: "user", Content: "hi"}}, nil)
	if err != nil {
		t.Fatalf("构造请求失败：%v", err)
	}
	raw, err := io.ReadAll(req.Body)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("请求体不是 JSON：%v", err)
	}
	if payload["reasoning_effort"] != "custom-high" {
		t.Fatalf("reasoning_effort 未合并：%v", payload["reasoning_effort"])
	}
	thinking, ok := payload["thinking"].(map[string]any)
	if !ok || thinking["type"] != "enabled" {
		t.Fatalf("thinking 未合并：%#v", payload["thinking"])
	}
	if payload["model"] != "demo" || payload["stream"] != true || payload["temperature"] != float64(0) {
		t.Fatalf("骨架字段被覆盖：%v", payload)
	}
	messages, ok := payload["messages"].([]any)
	if !ok || len(messages) != 1 {
		t.Fatalf("messages 被覆盖：%#v", payload["messages"])
	}
}

func TestValidateReasoningBody(t *testing.T) {
	cfg := Config{BaseURL: "https://example.com/v1", Model: "demo", MaxTokens: 8}
	cfg.ReasoningBody = map[string]any{"reasoning_effort": "high"}
	if err := ValidateEndpoint(cfg); err != nil {
		t.Fatalf("合法推理映射被拒：%v", err)
	}
	cfg.ReasoningBody = map[string]any{"model": "hacked"}
	if err := ValidateEndpoint(cfg); err == nil {
		t.Fatal("覆盖 model 的推理映射应被拒")
	}
	cfg.ReasoningBody = map[string]any{"blob": strings.Repeat("x", aiMaxExtraBodyBytes)}
	if err := ValidateEndpoint(cfg); err == nil {
		t.Fatal("超过体积上限的推理映射应被拒")
	}
	cfg.ReasoningBody = make(map[string]any, aiMaxExtraBodyKeys+1)
	for i := 0; i <= aiMaxExtraBodyKeys; i++ {
		cfg.ReasoningBody["k"+strings.Repeat("x", i)] = i
	}
	if err := ValidateEndpoint(cfg); err == nil {
		t.Fatal("超过键数上限的推理映射应被拒")
	}
}
