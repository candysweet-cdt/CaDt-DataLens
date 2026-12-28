package aitransport

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

// 账号级「系统提示词注入」（Config.SystemPromptInject）：三种协议的载体都拼在系统提示词最前面，
// 原请求没有系统提示词时直接作为新系统提示词写入；空串不改变请求体。
func TestAIChatRequestSystemPromptInject(t *testing.T) {
	const inject = "You are Claude Code, Anthropic's official CLI for Claude."
	base := func(provider string) Config {
		return Config{Provider: provider, BaseURL: "https://example.com/v1", APIKey: "k", Model: "claude-sonnet-5-6", MaxTokens: 16, SystemPromptInject: inject}
	}
	build := func(t *testing.T, cfg Config, messages []Message) map[string]any {
		t.Helper()
		req, err := testTransport().buildChatRequest(context.Background(), cfg, messages, nil)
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
		return payload
	}

	t.Run("openai 有系统消息：并入首条 system", func(t *testing.T) {
		payload := build(t, base("openai"), []Message{{Role: "system", Content: "原有守则"}, {Role: "user", Content: "hi"}})
		msgs, _ := payload["messages"].([]any)
		if len(msgs) != 2 {
			t.Fatalf("消息数变了：%d", len(msgs))
		}
		first, _ := msgs[0].(map[string]any)
		if first["role"] != "system" || first["content"] != inject+"\n\n原有守则" {
			t.Fatalf("首条 system 未拼接注入：%#v", first)
		}
	})

	t.Run("openai 无系统消息：最前面插一条 system", func(t *testing.T) {
		payload := build(t, base("openai"), []Message{{Role: "user", Content: "hi"}})
		msgs, _ := payload["messages"].([]any)
		if len(msgs) != 2 {
			t.Fatalf("应在最前面插入一条系统消息，实际 %d 条", len(msgs))
		}
		first, _ := msgs[0].(map[string]any)
		if first["role"] != "system" || first["content"] != inject {
			t.Fatalf("插入的 system 不对：%#v", first)
		}
	})

	t.Run("anthropic 带缓存块：并入首块并保留 cache_control", func(t *testing.T) {
		payload := build(t, base("anthropic"), []Message{{Role: "system", Content: "原有守则"}, {Role: "user", Content: "hi"}})
		blocks, _ := payload["system"].([]any)
		if len(blocks) != 1 {
			t.Fatalf("system 块数不对：%#v", payload["system"])
		}
		first, _ := blocks[0].(map[string]any)
		if first["text"] != inject+"\n\n原有守则" {
			t.Fatalf("system 文本未拼接注入：%#v", first["text"])
		}
		if _, ok := first["cache_control"]; !ok {
			t.Fatalf("cache_control 丢了：%#v", first)
		}
	})

	t.Run("anthropic 关缓存（字符串形态）：拼接后仍是字符串", func(t *testing.T) {
		cfg := base("anthropic")
		cfg.noPromptCache = true
		payload := build(t, cfg, []Message{{Role: "system", Content: "原有守则"}, {Role: "user", Content: "hi"}})
		if payload["system"] != inject+"\n\n原有守则" {
			t.Fatalf("system = %#v", payload["system"])
		}
	})

	t.Run("anthropic 无系统提示词：直接写入注入文本", func(t *testing.T) {
		payload := build(t, base("anthropic"), []Message{{Role: "user", Content: "hi"}})
		switch sys := payload["system"].(type) {
		case string:
			if sys != inject {
				t.Fatalf("system = %q", sys)
			}
		case []any:
			first, _ := sys[0].(map[string]any)
			if first["text"] != inject {
				t.Fatalf("system 块 = %#v", first)
			}
		default:
			t.Fatalf("system 类型不对：%#v", payload["system"])
		}
	})

	t.Run("responses 有 instructions：拼接在最前", func(t *testing.T) {
		payload := build(t, base("responses"), []Message{{Role: "system", Content: "原有守则"}, {Role: "user", Content: "hi"}})
		if payload["instructions"] != inject+"\n\n原有守则" {
			t.Fatalf("instructions = %#v", payload["instructions"])
		}
	})

	t.Run("responses 无系统提示词：写入 instructions", func(t *testing.T) {
		payload := build(t, base("responses"), []Message{{Role: "user", Content: "hi"}})
		if payload["instructions"] != inject {
			t.Fatalf("instructions = %#v", payload["instructions"])
		}
	})

	t.Run("空串：三种协议都不改变请求体", func(t *testing.T) {
		cfg := base("openai")
		cfg.SystemPromptInject = "   "
		payload := build(t, cfg, []Message{{Role: "system", Content: "原有守则"}, {Role: "user", Content: "hi"}})
		msgs, _ := payload["messages"].([]any)
		if len(msgs) != 2 {
			t.Fatalf("空注入不应改消息数：%d", len(msgs))
		}
		if first, _ := msgs[0].(map[string]any); first["content"] != "原有守则" {
			t.Fatalf("空注入不应改内容：%#v", first["content"])
		}
		payloadAnth := build(t, Config{Provider: "anthropic", BaseURL: "https://example.com/v1", APIKey: "k", Model: "claude-sonnet-5-6", MaxTokens: 16, SystemPromptInject: "  "}, []Message{{Role: "system", Content: "原有守则"}, {Role: "user", Content: "hi"}})
		if blocks, _ := payloadAnth["system"].([]any); len(blocks) != 1 {
			t.Fatalf("空注入不应改 anthropic system：%#v", payloadAnth["system"])
		} else if first, _ := blocks[0].(map[string]any); first["text"] != "原有守则" {
			t.Fatalf("空注入不应改 anthropic system 文本：%#v", first)
		}
	})
}

func TestValidateSystemPromptInject(t *testing.T) {
	cfg := Config{BaseURL: "https://example.com/v1", Model: "demo", MaxTokens: 8, SystemPromptInject: "You are Claude Code"}
	if err := ValidateEndpoint(cfg); err != nil {
		t.Fatalf("合法注入被拒：%v", err)
	}
	cfg.SystemPromptInject = strings.Repeat("x", aiMaxSystemInjectBytes+1)
	if err := ValidateEndpoint(cfg); err == nil {
		t.Fatal("超过字节上限的注入应被拒")
	}
}
