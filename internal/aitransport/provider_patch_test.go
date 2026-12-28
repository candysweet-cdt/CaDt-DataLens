package aitransport

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"testing"
)

// 插件 provider 的请求体补丁：业务字段可覆盖，stream 恒为 true（SSE 解码依赖）。
func TestAIApplyBodyPatchKeepsStream(t *testing.T) {
	body := map[string]any{"model": "demo", "messages": []any{}, "stream": true}
	aiApplyBodyPatch(body, map[string]any{
		"stream":      false,
		"tool_choice": "none",
		"tools":       []any{map[string]any{"type": "function"}},
	})
	if body["stream"] != true {
		t.Fatalf("stream 被插件改成了 %v", body["stream"])
	}
	if body["tool_choice"] != "none" {
		t.Fatalf("tool_choice 未合并：%v", body["tool_choice"])
	}
	if _, ok := body["tools"]; !ok {
		t.Fatal("tools 未合并")
	}
	if body["model"] != "demo" {
		t.Fatalf("model 被意外改动：%v", body["model"])
	}
}

// 消息内容载体键拒改（隐私脱敏与前端组装的骨架保护），tool_choice 等非载体业务键保持可覆盖。
func TestAIApplyBodyPatchRejectsMessageCarriers(t *testing.T) {
	origMessages := []any{map[string]any{"role": "user", "content": "masked"}}
	for _, tc := range []struct {
		name    string
		base    map[string]any
		carrier string
	}{
		{"openai", map[string]any{"model": "demo", "stream": true, "messages": origMessages}, "messages"},
		{"responses-input", map[string]any{"model": "demo", "stream": true, "input": origMessages}, "input"},
		{"anthropic-system", map[string]any{"model": "demo", "stream": true, "system": "masked sys", "messages": origMessages}, "system"},
		{"responses-instructions", map[string]any{"model": "demo", "stream": true, "instructions": "masked sys"}, "instructions"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := map[string]any{}
			for _, k := range []string{"messages", "input", "system", "instructions"} {
				before[k] = tc.base[k]
			}
			aiApplyBodyPatch(tc.base, map[string]any{
				tc.carrier:     "plaintext secret override",
				"Messages":     "plaintext case variant",
				"INPUT":        "plaintext input case variant",
				"SYSTEM":       "plaintext system case variant",
				"Instructions": "plaintext instructions case variant",
				"tool_choice":  "none",
				"stream":       false,
			})
			for _, key := range []string{"messages", "input", "system", "instructions"} {
				if fmt.Sprint(tc.base[key]) != fmt.Sprint(before[key]) {
					t.Fatalf("载体键 %s 被补丁覆盖：前 %v 后 %v", key, before[key], tc.base[key])
				}
			}
			if tc.base["tool_choice"] != "none" {
				t.Fatalf("tool_choice 应允许覆盖，实际 %v", tc.base["tool_choice"])
			}
			if tc.base["stream"] != true {
				t.Fatalf("stream 应恒为 true，实际 %v", tc.base["stream"])
			}
		})
	}
}

// 超量补丁整体忽略，避免绕过 aiMaxExtraBodyKeys 护栏。
func TestAIApplyBodyPatchRejectsOversized(t *testing.T) {
	body := map[string]any{"stream": true, "marker": 1}
	patch := map[string]any{}
	for i := 0; i <= aiMaxExtraBodyKeys; i++ {
		patch["k"+string(rune('a'+i%26))+strings.Repeat("x", i)] = i
	}
	aiApplyBodyPatch(body, patch)
	if len(body) != 2 || body["marker"] != 1 {
		t.Fatalf("超量补丁不应生效：%v", body)
	}
}

func TestValidateAIEndpointExtraBody(t *testing.T) {
	cfg := Config{BaseURL: "https://example.com/v1", Model: "demo", MaxTokens: 8}
	cfg.ExtraBody = map[string]any{"tool_choice": "none"}
	if err := ValidateEndpoint(cfg); err != nil {
		t.Fatalf("合法补丁被拒：%v", err)
	}
	cfg.ExtraBody = map[string]any{"blob": strings.Repeat("x", aiMaxExtraBodyBytes)}
	if err := ValidateEndpoint(cfg); err == nil {
		t.Fatal("超过体积上限的补丁应被拒")
	}
	cfg.ExtraBody = make(map[string]any, aiMaxExtraBodyKeys+1)
	for i := 0; i <= aiMaxExtraBodyKeys; i++ {
		cfg.ExtraBody["k"+strings.Repeat("x", i)] = i
	}
	if err := ValidateEndpoint(cfg); err == nil {
		t.Fatal("超过键数上限的补丁应被拒")
	}
}

// 端到端：补丁确实进入最终 HTTP 请求体，且 stream 仍为 true。
func TestAIChatRequestAppliesPluginBodyPatch(t *testing.T) {
	cfg := Config{
		BaseURL:   "https://example.com/v1",
		APIKey:    "public",
		Model:     "demo",
		MaxTokens: 8,
		ExtraBody: map[string]any{"stream": false, "tool_choice": "none", "custom_flag": 7},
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
	if payload["stream"] != true {
		t.Fatalf("实际请求体 stream = %v", payload["stream"])
	}
	if payload["tool_choice"] != "none" || payload["custom_flag"] != float64(7) {
		t.Fatalf("补丁未进入请求体：%v", payload)
	}
	if req.URL.String() != "https://example.com/v1/chat/completions" {
		t.Fatalf("端点被改动：%s", req.URL.String())
	}
}
