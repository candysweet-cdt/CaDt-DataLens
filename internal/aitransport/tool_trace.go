package aitransport

// tool_trace.go：从合并补丁后的请求提取工具结构，仅随对应调用事件返回。
// 请求级缓存不含描述、参数值、请求正文、账号或地址，不跨请求共享。
import (
	"encoding/json"
	"sort"
)

type wireToolContract struct {
	Protocol string   `json:"protocol"`
	Fields   []string `json:"fields"`
	Required []string `json:"required"`
	Strict   *bool    `json:"strict,omitempty"`
	Model    string   `json:"model,omitempty"`
}

type wireToolKey struct{}

// 用最终 JSON 编解码统一 RawMessage、插件 map 和三种协议的嵌套形状。
// 无效或过大的诊断条目直接略过，不影响请求。
func newToolContracts(protocol string, payload map[string]any) map[string]*wireToolContract {
	if payload["tools"] == nil {
		return nil
	}
	raw, err := json.Marshal(payload["tools"])
	if err != nil {
		return nil
	}
	var list []json.RawMessage
	if json.Unmarshal(raw, &list) != nil {
		return nil
	}
	model, _ := payload["model"].(string)
	if len(model) > 128 {
		model = ""
	}
	out := make(map[string]*wireToolContract)
	for _, entry := range list {
		var item struct {
			Name       string
			Function   json.RawMessage
			Strict     *bool
			Parameters json.RawMessage
			Input      json.RawMessage `json:"input_schema"`
		}
		if json.Unmarshal(entry, &item) != nil {
			continue
		}
		if protocol == "openai" {
			inner := item.Function
			item.Name = ""
			item.Strict = nil
			item.Parameters = nil
			if json.Unmarshal(inner, &item) != nil {
				continue
			}
		}
		schema := item.Parameters
		if protocol == "anthropic" {
			schema = item.Input
		}
		var shape struct {
			Properties map[string]json.RawMessage
			Required   []string
		}
		if item.Name == "" || json.Unmarshal(schema, &shape) != nil || len(shape.Properties) > 128 || len(shape.Required) > 128 {
			continue
		}
		fields := make([]string, 0, len(shape.Properties))
		for key := range shape.Properties {
			fields = append(fields, key)
		}
		sort.Strings(fields)
		sort.Strings(shape.Required)
		out[item.Name] = &wireToolContract{Protocol: protocol, Model: model, Fields: fields, Required: shape.Required, Strict: item.Strict}
	}
	return out
}
