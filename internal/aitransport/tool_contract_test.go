package aitransport

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"testing"
)

func TestDesktopReadToolContracts(t *testing.T) {
	tools := []ToolDef{
		{Name: "mcp__windows__Observe", Parameters: json.RawMessage(`{"type":"object","properties":{"cursor":{"type":"string"}}}`)},
		{Name: "mcp__windows__Find", Parameters: json.RawMessage(`{"type":"object","properties":{"query":{"type":"string"},"verify":{"type":"object"}},"required":["query"]}`)},
		{Name: "mcp__windows__AppRead", Parameters: json.RawMessage(`{"type":"object","properties":{"window":{"type":"string"},"range":{"type":"string"}},"required":["window"]}`)},
		{Name: "mcp__windows__Click", Parameters: json.RawMessage(`{"type":"object","properties":{}}`)},
		{Name: "mcp__other__Find", Parameters: json.RawMessage(`{"type":"object","properties":{}}`)},
	}
	for _, protocol := range []string{"openai", "responses", "anthropic"} {
		t.Run(protocol, func(t *testing.T) {
			cfg := Config{Provider: protocol, BaseURL: "https://contract.invalid/v1", APIKey: "dummy", Model: "example"}
			req, err := testTransport().buildChatRequest(context.Background(), cfg, []Message{{Role: "user", Content: "contract"}}, tools)
			if err != nil {
				t.Fatal(err)
			}
			defer req.Body.Close()
			var payload map[string]any
			if err := json.NewDecoder(req.Body).Decode(&payload); err != nil {
				t.Fatal(err)
			}
			contracts := newToolContracts(protocol, payload)
			for i, tool := range tools {
				c := contracts[tool.Name]
				if c == nil {
					t.Fatal(tool.Name)
				}
				wantFalse := i < 3 && protocol != "anthropic"
				if (c.Strict != nil) != wantFalse || (c.Strict != nil && *c.Strict) {
					t.Errorf("%s strict=%v, want explicit false: %t", tool.Name, c.Strict, wantFalse)
				}
				var original any
				if err := json.Unmarshal(tool.Parameters, &original); err != nil {
					t.Fatal(err)
				}
				if string(mustJSON(t, extractToolSchema(t, protocol, payload, tool.Name))) != string(mustJSON(t, original)) {
					t.Errorf("%s 参数契约被改写", tool.Name)
				}
			}
		})
	}
}

func TestToolContractTrace(t *testing.T) {
	tools := []ToolDef{{Name: "spawn_agent", Description: "private description", Parameters: json.RawMessage(`{"type":"object","properties":{"task":{"description":"hidden"},"name":{},"provider":{}},"required":["name","task"]}`)}}
	for _, p := range []string{"openai", "responses", "anthropic"} {
		t.Run(p, func(t *testing.T) {
			cfg := Config{Provider: p, BaseURL: "https://contract.invalid/v1", APIKey: "dummy", Model: "example"}
			req, e := testTransport().buildChatRequest(context.Background(), cfg, []Message{{Role: "user", Content: "secret"}}, tools)
			if e != nil {
				t.Fatal(e)
			}
			traces := req.Context().Value(wireToolKey{}).(map[string]*wireToolContract)
			trace := traces["spawn_agent"]
			if trace == nil || trace.Protocol != p || trace.Model != "example" || trace.Strict != nil || string(mustJSON(t, trace.Fields)) != `["name","provider","task"]` || len(trace.Required) != 2 {
				t.Fatal(trace)
			}
		})
	}
	patched := map[string]any{}
	if err := json.Unmarshal([]byte(`{"tools":[{"function":{"name":"x","strict":false,"parameters":{"properties":{"flag":{}}}}}]}`), &patched); err != nil {
		t.Fatal(err)
	}
	trace := newToolContracts("openai", patched)["x"]
	if trace == nil || trace.Strict == nil || *trace.Strict || len(trace.Fields) != 1 || trace.Fields[0] != "flag" {
		t.Fatal(trace)
	}
}

type toolContractSample struct {
	Name       string   `json:"name"`
	Required   []string `json:"required"`
	Properties map[string]struct {
		Type string `json:"type"`
	} `json:"properties"`
}

// TestToolContractLocalRequestBodies 只验证本机生成的请求体，不请求模型或网关。
// 三种协议都应保持同一份最小工具定义：仅 path 必填，四个窗口字段可选，字段不丢失。
func TestToolContractLocalRequestBodies(t *testing.T) {
	raw, err := readToolContractSample()
	if err != nil {
		t.Fatal(err)
	}
	samples := []toolContractSample{raw["read_file"], raw["control"]}
	tools := make([]ToolDef, 0, len(samples))
	for _, sample := range samples {
		parameters, marshalErr := json.Marshal(map[string]any{
			"type":                 "object",
			"properties":           sample.Properties,
			"required":             sample.Required,
			"additionalProperties": false,
		})
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		tools = append(tools, ToolDef{
			Name:        sample.Name,
			Description: "contract probe",
			Parameters:  parameters,
		})
	}

	for _, provider := range []string{"openai", "responses", "anthropic"} {
		t.Run(provider, func(t *testing.T) {
			cfg := Config{
				Provider: provider,
				BaseURL:  "https://contract.invalid/v1",
				APIKey:   "test-key",
				Model:    "contract-model",
			}
			req, buildErr := testTransport().buildChatRequest(context.Background(), cfg,
				[]Message{{Role: "user", Content: "contract"}}, tools)
			if buildErr != nil {
				t.Fatal(buildErr)
			}
			body, readErr := io.ReadAll(req.Body)
			if readErr != nil {
				t.Fatal(readErr)
			}
			var payload map[string]any
			if unmarshalErr := json.Unmarshal(body, &payload); unmarshalErr != nil {
				t.Fatal(unmarshalErr)
			}
			for _, sample := range samples {
				got := extractToolSchema(t, provider, payload, sample.Name)
				// 与真实 schema 字节无关，按结构化 JSON 比较类型、必填集合和可选性。
				wantBytes, marshalErr := json.Marshal(map[string]any{
					"type":                 "object",
					"properties":           sample.Properties,
					"required":             sample.Required,
					"additionalProperties": false,
				})
				if marshalErr != nil {
					t.Fatal(marshalErr)
				}
				var want any
				if unmarshalErr := json.Unmarshal(wantBytes, &want); unmarshalErr != nil {
					t.Fatal(unmarshalErr)
				}
				gotBytes, marshalErr := json.Marshal(got)
				if marshalErr != nil {
					t.Fatal(marshalErr)
				}
				var gotNormalized any
				if unmarshalErr := json.Unmarshal(gotBytes, &gotNormalized); unmarshalErr != nil {
					t.Fatal(unmarshalErr)
				}
				if string(mustJSON(t, gotNormalized)) != string(mustJSON(t, want)) {
					t.Fatalf("%s 的 %s 参数契约改变：got %s want %s",
						provider, sample.Name, mustJSON(t, gotNormalized), mustJSON(t, want))
				}
			}
		})
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func readToolContractSample() (map[string]toolContractSample, error) {
	content, err := os.ReadFile("testdata/read_file_contract.json")
	if err != nil {
		return nil, err
	}
	var samples map[string]toolContractSample
	if err := json.Unmarshal(content, &samples); err != nil {
		return nil, err
	}
	return samples, nil
}

func extractToolSchema(t *testing.T, provider string, payload map[string]any, name string) any {
	t.Helper()
	list, ok := payload["tools"].([]any)
	if !ok {
		t.Fatalf("%s 请求没有 tools 数组", provider)
	}
	for _, rawTool := range list {
		tool, _ := rawTool.(map[string]any)
		function := tool
		if provider == "openai" {
			function, _ = tool["function"].(map[string]any)
		}
		if function == nil || function["name"] != name {
			continue
		}
		key := "parameters"
		if provider == "anthropic" {
			key = "input_schema"
		}
		return function[key]
	}
	t.Fatalf("%s 请求里找不到工具 %s", provider, name)
	return nil
}
