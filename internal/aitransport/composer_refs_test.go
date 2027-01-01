// composer_refs_test.go：核对三种协议最终 HTTP 请求中的用户引用清单与图片顺序。
// 输入已完成投影和脱敏；这里只测传输层，不测试前端去重、编号或脱敏算法。
package aitransport

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

func TestAIProjectedComposerRefsWire(t *testing.T) {
	const projected = `<composer_refs v="1">
  <session ref="会话1" id="session-aaa"/>
  <image ref="图1" index="1"/>
  <image ref="图2" index="2"/>
</composer_refs>

[会话1] [PRIV_KEY_1]
[图1] [图2] [图1]`
	const title = "LOCAL_TITLE_SENTINEL"
	const unmasked = "UNMASKED_SENTINEL"
	a := ImagePart{Mime: "image/png", Data: base64.StdEncoding.EncodeToString([]byte("fake-image-A"))}
	b := ImagePart{Mime: "image/png", Data: base64.StdEncoding.EncodeToString([]byte("fake-image-B"))}

	for _, tc := range []struct {
		provider, path, carrier, textType, imageType string
	}{
		{"openai", "/v1/chat/completions", "messages", "text", "image_url"},
		{"responses", "/v1/responses", "input", "input_text", "input_image"},
		{"anthropic", "/v1/messages", "messages", "text", "image"},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			cfg := Config{Provider: tc.provider, BaseURL: "https://example.invalid/v1", APIKey: "fake", Model: "demo", MaxTokens: 16}
			// user 不应发送 Name / Thinking；借这两个旁路字段放哨兵，防止整条消息被透传。
			msg := Message{Role: "user", Content: projected, Images: []ImagePart{a, b}, Name: title, Thinking: unmasked}
			req, err := testTransport().buildChatRequest(context.Background(), cfg, []Message{msg}, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer req.Body.Close()
			if req.URL.Path != tc.path {
				t.Fatalf("请求路径 = %s，期望 %s", req.URL.Path, tc.path)
			}
			raw, err := io.ReadAll(req.Body)
			if err != nil {
				t.Fatal(err)
			}
			body := string(raw)
			if strings.Contains(body, title) || strings.Contains(body, unmasked) || strings.Contains(body, `"title"`) {
				t.Fatal("请求体携带了标题或未脱敏哨兵")
			}
			if strings.Count(body, "session-aaa") != 1 || strings.Count(body, "[PRIV_KEY_1]") != 1 {
				t.Fatal("会话 ID 和脱敏占位符在请求体中应各出现一次")
			}

			var payload map[string]json.RawMessage
			if err := json.Unmarshal(raw, &payload); err != nil {
				t.Fatal(err)
			}
			var messages []struct {
				Role    string
				Content []map[string]any
			}
			if err := json.Unmarshal(payload[tc.carrier], &messages); err != nil {
				t.Fatal(err)
			}
			if len(messages) != 1 || messages[0].Role != "user" {
				t.Fatal("清单和图片应同属唯一的用户消息")
			}
			parts := messages[0].Content
			if len(parts) != 3 || parts[0]["type"] != tc.textType || parts[0]["text"] != projected {
				t.Fatalf("期望原样的引用清单和正文，后接两张图；实际共 %d 块", len(parts))
			}
			for i, want := range []ImagePart{a, b} {
				part := parts[i+1]
				if part["type"] != tc.imageType || strings.Count(body, want.Data) != 1 {
					t.Fatalf("图%d 类型不符或媒体数据未恰好发送一次", i+1)
				}
				if !composerImageMatches(tc.provider, part, want) {
					t.Fatalf("图%d 的媒体数据与清单顺序不符", i+1)
				}
			}
		})
	}
}

func composerImageMatches(provider string, part map[string]any, want ImagePart) bool {
	dataURL := "data:" + want.Mime + ";base64," + want.Data
	switch provider {
	case "openai":
		obj, _ := part["image_url"].(map[string]any)
		return obj["url"] == dataURL
	case "responses":
		return part["image_url"] == dataURL
	case "anthropic":
		src, _ := part["source"].(map[string]any)
		return src["type"] == "base64" && src["media_type"] == want.Mime && src["data"] == want.Data
	}
	return false
}
