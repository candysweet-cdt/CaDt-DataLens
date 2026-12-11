// run.go：桥的 stdio MCP server——initialize / tools/list / tools/call / ping。
//
// 只实现桥需要的会话面：stdio JSON-RPC，一行一消息；不实现 sampling / roots /
// resources / prompts。工具清单由 bridge.json 自动派生（占位符即入参），异步工具
// 额外派生 <name>__status / <name>__cancel。
package mcpbridge

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
)

const (
	bridgeServerName = "datalens-mcp-bridge"
	rpcParseError    = -32700
	rpcInvalidReq    = -32600
	rpcMethodMissing = -32601
	rpcInvalidParams = -32602
	rpcInternal      = -32603
)

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

// Serve 在 stdin/stdout 上跑 MCP 会话，直到 stdin 关闭。
func Serve(cfg Config, version string, stdin io.Reader, stdout io.Writer) error {
	reader := bufio.NewReaderSize(stdin, 1<<20)
	writer := bufio.NewWriter(stdout)
	defer writer.Flush()
	for {
		line, err := readMessage(reader)
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
		if len(strings.TrimSpace(string(line))) == 0 {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal(line, &req); err != nil {
			writeResponse(writer, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: rpcParseError, Message: "JSON 解析失败"}})
			continue
		}
		if len(req.ID) == 0 {
			continue // 通知（notifications/initialized 等）不需要响应
		}
		result, rpcErr := dispatch(cfg, req, version)
		resp := rpcResponse{JSONRPC: "2.0", ID: req.ID}
		if rpcErr != nil {
			resp.Error = rpcErr
		} else {
			resp.Result = result
		}
		writeResponse(writer, resp)
	}
}

// readMessage：stdio MCP 规定一行一条 JSON-RPC 消息（不允许多行消息）。
// 一行解析失败就按 parse error 回复并继续读下一行，不把后续请求吞进同一缓冲区。
func readMessage(reader *bufio.Reader) ([]byte, error) {
	line, err := reader.ReadBytes('\n')
	if len(line) > 0 {
		return bytes.TrimSpace(line), nil
	}
	return nil, err
}

func writeResponse(writer *bufio.Writer, resp rpcResponse) {
	raw, err := json.Marshal(resp)
	if err != nil {
		return
	}
	_, _ = writer.Write(raw)
	_ = writer.WriteByte('\n')
	_ = writer.Flush()
}

func dispatch(cfg Config, req rpcRequest, version string) (any, *rpcError) {
	switch req.Method {
	case "initialize":
		return map[string]any{
			"protocolVersion": negotiateVersion(req.Params),
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": bridgeServerName, "version": strings.TrimPrefix(version, "v")},
		}, nil
	case "server/discover":
		return map[string]any{
			"protocolVersion": negotiateVersion(req.Params),
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": bridgeServerName, "version": strings.TrimPrefix(version, "v")},
			"instructions":    "HTTP 工具桥：工具由 bridge.json 声明，结果中的 files 为落盘产物路径。",
		}, nil
	case "ping":
		return map[string]any{}, nil
	case "tools/list":
		return map[string]any{"tools": toolList(cfg)}, nil
	case "tools/call":
		return callTool(cfg, req.Params, version)
	default:
		return nil, &rpcError{Code: rpcMethodMissing, Message: "未知方法：" + req.Method}
	}
}

func negotiateVersion(params json.RawMessage) string {
	var probe struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if len(params) > 0 {
		_ = json.Unmarshal(params, &probe)
	}
	if strings.TrimSpace(probe.ProtocolVersion) != "" {
		return probe.ProtocolVersion
	}
	return "2025-06-18"
}

func callTool(cfg Config, params json.RawMessage, version string) (any, *rpcError) {
	var call struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
	}
	if err := json.Unmarshal(params, &call); err != nil {
		return nil, &rpcError{Code: rpcInvalidParams, Message: "tools/call 参数解析失败"}
	}
	if strings.TrimSpace(call.Name) == "" {
		return nil, &rpcError{Code: rpcInvalidParams, Message: "缺少工具名"}
	}
	payload, err := ExecuteTool(cfg, call.Name, call.Arguments, version)
	if err != nil {
		return map[string]any{
			"content": []map[string]any{{"type": "text", "text": err.Error()}},
			"isError": true,
		}, nil
	}
	raw, _ := json.Marshal(payload)
	return map[string]any{
		"content": []map[string]any{{"type": "text", "text": string(raw)}},
	}, nil
}

// ---------- 工具清单派生 ----------

type toolSchema struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

func toolList(cfg Config) []toolSchema {
	names := make([]string, 0, len(cfg.Tools))
	for name := range cfg.Tools {
		names = append(names, name)
	}
	sort.Strings(names)
	out := make([]toolSchema, 0, len(names)*2)
	for _, name := range names {
		tool := cfg.Tools[name]
		out = append(out, toolSchema{
			Name:        name,
			Description: "HTTP 工具桥 · " + name,
			InputSchema: schemaFor(tool, false),
		})
		if tool.Async != nil {
			out = append(out, toolSchema{
				Name:        name + "__status",
				Description: "查询异步任务状态；完成时返回产物路径。",
				InputSchema: schemaFor(tool, true),
			}, toolSchema{
				Name:        name + "__cancel",
				Description: "取消异步任务（远端未声明取消端点时报错）。",
				InputSchema: map[string]any{
					"type":       "object",
					"properties": map[string]any{"jobId": map[string]any{"type": "string", "description": "提交返回的任务 id"}},
					"required":   []string{"jobId"},
				},
			})
		}
	}
	return out
}

var canonicalParams = map[string]map[string]any{
	"query":      {"type": "string", "description": "搜索词"},
	"maxResults": {"type": "number", "description": "结果条数"},
	"url":        {"type": "string", "description": "目标 URL"},
	"maxChars":   {"type": "number", "description": "正文最大字符数"},
	"path":       {"type": "string", "description": "本地文件路径或 http(s) URL"},
	"purpose":    {"type": "string", "description": "OCR 用途（text_recognition / rich_layout_recognition）"},
	"text":       {"type": "string", "description": "待处理文本"},
	"voice":      {"type": "string", "description": "音色"},
	"targetLang": {"type": "string", "description": "目标语言"},
	"sourceLang": {"type": "string", "description": "源语言"},
	"prompt":     {"type": "string", "description": "生成提示词"},
	"size":       {"type": "string", "description": "尺寸"},
	"n":          {"type": "number", "description": "数量"},
	"seed":       {"type": "number", "description": "随机种子"},
	"outputPath": {"type": "string", "description": "工作区相对产物目录（可选）"},
	"reference":  {"type": "array", "items": map[string]any{"type": "string"}, "description": "参考图（路径或 URL，可多张）"},
}

func schemaFor(tool Tool, status bool) map[string]any {
	if status {
		return map[string]any{
			"type":       "object",
			"properties": map[string]any{"jobId": map[string]any{"type": "string", "description": "提交返回的任务 id"}},
			"required":   []string{"jobId"},
		}
	}
	names := placeholderNames(tool)
	if tool.FileParam != "" {
		names[tool.FileParam] = true
	}
	if tool.FileParams != "" {
		names[tool.FileParams] = true
	}
	properties := map[string]any{}
	required := []string{}
	for name := range names {
		if name == "workspace" || name == "jobId" {
			continue // workspace 宿主注入；jobId 只属于状态工具
		}
		spec, ok := canonicalParams[name]
		if !ok {
			spec = map[string]any{"type": "string"}
		}
		properties[name] = spec
		switch name {
		case "query", "url", "path", "text", "prompt":
			required = append(required, name)
		}
	}
	sort.Strings(required)
	return map[string]any{
		"type":       "object",
		"properties": properties,
		"required":   required,
	}
}

func placeholderNames(tool Tool) map[string]bool {
	names := map[string]bool{}
	var walk func(any)
	walk = func(value any) {
		switch node := value.(type) {
		case string:
			for {
				start := strings.Index(node, "{{")
				if start < 0 {
					return
				}
				end := strings.Index(node[start+2:], "}}")
				if end < 0 {
					return
				}
				name := strings.TrimSpace(node[start+2 : start+2+end])
				if name != "" {
					names[name] = true
				}
				node = node[start+2+end+2:]
			}
		case map[string]any:
			for _, item := range node {
				walk(item)
			}
		case []any:
			for _, item := range node {
				walk(item)
			}
		}
	}
	walk(map[string]any{"body": tool.Body, "fields": tool.Fields})
	if tool.Edit != nil {
		for name := range placeholderNames(*tool.Edit) {
			names[name] = true
		}
	}
	return names
}

// Run 读取配置并在 stdio 上服务；返回进程退出码。
func Run(configPath, version string, stdin io.Reader, stdout, stderr io.Writer) int {
	cfg, err := LoadConfig(configPath)
	if err != nil {
		fmt.Fprintln(stderr, "datalens mcp-bridge："+err.Error())
		return 2
	}
	if err := Serve(cfg, version, stdin, stdout); err != nil {
		fmt.Fprintln(stderr, "datalens mcp-bridge 会话结束："+err.Error())
		return 1
	}
	return 0
}

// 让 os.Stdin/os.Stdout 的默认用法在测试里可替换。
var defaultIO = struct {
	stdin  io.Reader
	stdout io.Writer
	stderr io.Writer
}{os.Stdin, os.Stdout, os.Stderr}
