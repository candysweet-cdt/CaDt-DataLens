// mcp_transport_http.go：Streamable HTTP 传输（MCP 2026-07-28）——每消息一次 POST，
// 响应为 application/json（单条响应）或 text/event-stream（请求级 SSE，一或多条消息）。
//
// 规范要点（本实现遵循的部分）：
//   - 单端点：所有 JSON-RPC 消息 POST 到配置的 URL；不再有 GET 流、没有协议级 session id。
//   - Accept 必须同时声明 application/json 与 text/event-stream（server 二选一返回）。
//   - 协商后的协议版本经 `MCP-Protocol-Version` 请求头回带（未协商时不带）。
//   - 通知同样 POST，server 回 202/204 或空体。
//
// 安全（P2 安全闸）：
//   - URL 白名单在 ValidateServer 就拦了（https / http-仅回环）；
//   - 拨号期用 netguard.Control 校验实际 IP（DNS 重绑定在这一层拦住）；**回环例外**——
//     用户显式配的 http://127.0.0.1 是本地自建 server，不走公网闸；
//   - 不跟随重定向（防跳去内网）；静态头 + Bearer 由配置给出，令牌不进日志。
package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"datalens/internal/netguard"
)

const (
	mcpHTTPMaxBodyBytes = 8 << 20 // 单次响应体上限（与 stdio 单行上限同量级）
	mcpHTTPAccept       = "application/json, text/event-stream"

	// 2026-07-28 修订的硬要求（评审补充）：
	//   - 每 POST 必带 `MCP-Protocol-Version` 与 `Mcp-Method`；
	//   - tools/call / resources/read / prompts/get 还必带 `Mcp-Name`；
	//   - 头体不符 server 回 400 与 -32020（HeaderMismatch）。
	mcpHeaderProtocolVersion = "MCP-Protocol-Version"
	mcpHeaderMethod          = "Mcp-Method"
	mcpHeaderName            = "Mcp-Name"
	// rpcHeaderMismatchCode 是 HeaderMismatch 的 JSON-RPC 错误码（头体不符时的诊断标记）。
	rpcHeaderMismatchCode = -32020

	// 传输双协议模式：newProtocol（2026-07-28，无握手、_meta 带版本与能力）与
	// legacy（≤2025-06-18，initialize + notifications/initialized 老握手）。
	// 协商策略：先探测 `server/discover`（新协议必实现），失败回退老握手——
	// stdio 与远程生态仍大量是 2025-x，不能直接切无握手。
	httpModeLegacy    = "legacy"
	httpModeNewProto  = "new-protocol"
	mcpProtoNewLatest = "2026-07-28"
)

// discoverInfo 是 `server/discover` 的响应：新协议用它取代 initialize 握手
// （版本、能力、身份一次性公布）。
type discoverInfo struct {
	ProtocolVersions []string `json:"protocolVersions"`
	ProtocolVersion  string   `json:"protocolVersion"` // 兼容单数形式
	ServerInfo       struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	} `json:"serverInfo"`
	Instructions string          `json:"instructions"`
	Capabilities json.RawMessage `json:"capabilities"`
}

// negotiateVersion 从 server 公布的版本列表里选一个我们支持的：优先 2026-07-28，
// 否则取 server 声明的第一个（server 说了算，与老握手的「以 server 返回为准」同口径）。
func (d *discoverInfo) negotiateVersion() string {
	for _, v := range d.ProtocolVersions {
		if v == mcpProtoNewLatest {
			return v
		}
	}
	if d.ProtocolVersion != "" {
		return d.ProtocolVersion
	}
	if len(d.ProtocolVersions) > 0 {
		return d.ProtocolVersions[0]
	}
	return mcpProtoNewLatest
}

type httpTransport struct {
	deps Deps
	name string
	cfg  MCPServerConfig

	endpoint *url.URL
	client   *http.Client

	// mode 与 discovered 只在 start（协商）里写、之后只读，无需加锁。
	mode       string // httpModeLegacy / httpModeNewProto
	discovered *discoverInfo

	// version 协商后的协议版本（initialize 响应里 server 回的）；空 = 未协商。
	version atomic.Value // string

	closed atomic.Bool
}

func newHTTPTransport(name string, cfg MCPServerConfig, deps Deps) (*httpTransport, error) {
	raw := strings.TrimSpace(cfg.URL)
	if raw == "" {
		return nil, errors.New("远程来源缺少 MCP 端点 URL")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("URL 无效：%w", err)
	}
	t := &httpTransport{deps: deps, name: name, cfg: cfg, endpoint: u}
	t.version.Store("")
	t.client = &http.Client{
		// 不跟随重定向：远程 server 不该把人往别处带（尤其内网）。
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport:     &http.Transport{DialContext: mcpHTTPDialContext(u)},
		// 单次请求的总超时由调用方 ctx 控制（startup / call），这里不再叠加。
	}
	return t, nil
}

// mcpHTTPDialContext 返回拨号器：回环地址直连，其余目标过 netguard 的公网校验。
// 回环例外是本功能的核心用法（用户自己开的本地 MCP server），不是疏漏。
func mcpHTTPDialContext(endpoint *url.URL) func(context.Context, string, string) (net.Conn, error) {
	loopbackEndpoint := isLoopbackHost(endpoint.Hostname())
	plain := &net.Dialer{Timeout: 10 * time.Second}
	guarded := &net.Dialer{Timeout: 10 * time.Second, Control: netguard.Control}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if loopbackEndpoint {
			return plain.DialContext(ctx, network, addr)
		}
		return guarded.DialContext(ctx, network, addr)
	}
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "[::1]" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// start 做双协议协商：先探测 `server/discover`（2026-07-28 必实现），拿到结果即
// 进入无握手模式；任何失败（404/405/-32601/网络错）都回退老握手——探测失败的
// 具体原因只在日志里留痕，真正的失败原因由随后的 initialize 暴露。
func (t *httpTransport) start(ctx context.Context) error {
	t.mode = httpModeLegacy
	info, err := t.probeDiscover(ctx)
	if err != nil {
		t.deps.logf("warn", "MCP %s server/discover 探测失败，回退老握手：%v", t.name, err)
		return nil // 回退不视作失败：老握手走 initialize
	}
	t.mode = httpModeNewProto
	t.discovered = info
	t.setProtocolVersion(info.negotiateVersion())
	return nil
}

// probeDiscover 发一次 server/discover 探测。只认「有 result 的响应」为成功：
// method-not-found（-32601）与 4xx 都按「server 不支持新协议」处理。
func (t *httpTransport) probeDiscover(ctx context.Context) (*discoverInfo, error) {
	if t.closed.Load() {
		return nil, errConnClosed
	}
	body, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "server/discover", "params": map[string]any{},
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.endpoint.String(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", mcpHTTPAccept)
	// 探测时自报我们支持的新协议版本；老 server 会按 method-not-found 拒掉。
	req.Header.Set(mcpHeaderProtocolVersion, mcpProtoNewLatest)
	req.Header.Set(mcpHeaderMethod, "server/discover")
	for k, v := range t.cfg.Headers {
		if strings.EqualFold(k, "content-type") || strings.EqualFold(k, "accept") {
			continue
		}
		req.Header.Set(k, v)
	}
	if tok := t.bearerToken(); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	res, err := t.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		limited := io.LimitReader(res.Body, 512)
		detail, _ := io.ReadAll(limited)
		return nil, fmt.Errorf("HTTP %d：%s", res.StatusCode, strings.TrimSpace(string(detail)))
	}
	var rdr io.Reader = io.LimitReader(res.Body, mcpHTTPMaxBodyBytes)
	ctype := strings.ToLower(res.Header.Get("Content-Type"))
	var msg *rpcMessage
	if strings.Contains(ctype, "text/event-stream") {
		msg, err = parseSSEResponse(rdr)
	} else {
		var data []byte
		data, err = io.ReadAll(rdr)
		if err == nil {
			msg, err = tryUnmarshalRPC(data)
		}
	}
	if err != nil {
		return nil, err
	}
	if msg == nil || msg.Error != nil || len(msg.Result) == 0 {
		if msg != nil && msg.Error != nil {
			return nil, fmt.Errorf("JSON-RPC %d：%s", msg.Error.Code, msg.Error.Message)
		}
		return nil, errors.New("探测响应缺少 result")
	}
	var info discoverInfo
	if err := json.Unmarshal(msg.Result, &info); err != nil {
		return nil, fmt.Errorf("discover 响应解析失败：%w", err)
	}
	return &info, nil
}

// tryUnmarshalRPC 把一段 JSON 尝试解析为 JSON-RPC 消息；空体按 nil 处理。
func tryUnmarshalRPC(data []byte) (*rpcMessage, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return &rpcMessage{}, nil
	}
	var msg rpcMessage
	if err := json.Unmarshal(data, &msg); err != nil {
		return nil, fmt.Errorf("MCP HTTP 响应解析失败：%w", err)
	}
	return &msg, nil
}

func (t *httpTransport) isNegotiated() bool { return t.mode == httpModeNewProto }

func (t *httpTransport) setProtocolVersion(v string) { t.version.Store(v) }
func (t *httpTransport) protocolVersion() string {
	if v, ok := t.version.Load().(string); ok {
		return v
	}
	return ""
}

func (t *httpTransport) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	payload := t.buildRequest(method, params, true)
	resp, err := t.post(ctx, method, params, payload)
	if err != nil {
		return nil, err
	}
	if resp.Error != nil {
		return nil, resp.Error
	}
	if len(resp.Result) == 0 {
		return nil, fmt.Errorf("MCP %s 响应缺少 result", method)
	}
	return resp.Result, nil
}

func (t *httpTransport) notify(ctx context.Context, method string, params any) error {
	payload := t.buildRequest(method, params, false)
	_, err := t.post(ctx, method, params, payload)
	return err
}

// buildRequest 组装 JSON-RPC 消息体。新协议模式下按规范把协议版本与客户端能力
// 塞进 params._meta（每个请求自带，握手已删除）。
func (t *httpTransport) buildRequest(method string, params any, withID bool) map[string]any {
	req := map[string]any{"jsonrpc": "2.0", "method": method}
	if withID {
		req["id"] = 1
	}
	p, _ := params.(map[string]any)
	if params == nil {
		p = nil
	}
	if t.isNegotiated() {
		if p == nil {
			p = map[string]any{}
		}
		if _, has := p["_meta"]; !has {
			p["_meta"] = map[string]any{
				"protocolVersion": t.protocolVersion(),
				"capabilities":    map[string]any{}, // 不声明 sampling/roots/elicitation
				"clientInfo": map[string]any{
					"name":    mcpClientName,
					"version": strings.TrimPrefix(t.deps.Version, "v"),
				},
			}
		}
	}
	if p != nil {
		req["params"] = p
	}
	return req
}

// headerName 提取 Mcp-Name 头的值：tools/call / resources/read / prompts/get 的
// params.name。其余方法不带头。
func headerName(method string, params any) string {
	switch method {
	case "tools/call", "resources/read", "prompts/get":
	default:
		return ""
	}
	if m, ok := params.(map[string]any); ok {
		if name, ok := m["name"].(string); ok {
			return name
		}
	}
	return ""
}

// post 发一条 JSON-RPC 消息并拿回**一条**响应（请求-响应语义；通知的回包被丢弃）。
// 响应可能是 application/json（直接解）或 text/event-stream（逐帧找第一条带 result/error 的消息）。
func (t *httpTransport) post(ctx context.Context, method string, params any, payload any) (*rpcMessage, error) {
	if t.closed.Load() {
		return nil, errConnClosed
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("MCP 请求序列化失败：%w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.endpoint.String(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", mcpHTTPAccept)
	if v := t.protocolVersion(); v != "" {
		req.Header.Set(mcpHeaderProtocolVersion, v)
	}
	// 2026-07-28 强制头：每 POST 必带 Mcp-Method；按名寻址的方法再带 Mcp-Name。
	// 头体不符 server 会回 400 / -32020（HeaderMismatch）。
	req.Header.Set(mcpHeaderMethod, method)
	if name := headerName(method, params); name != "" {
		req.Header.Set(mcpHeaderName, name)
	}
	for k, v := range t.cfg.Headers {
		if strings.EqualFold(k, "content-type") || strings.EqualFold(k, "accept") {
			continue // 协议必需的请求头不允许被配置覆盖
		}
		req.Header.Set(k, v)
	}
	if tok := t.bearerToken(); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}

	res, err := t.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("MCP HTTP 请求失败：%w", err)
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusAccepted || res.StatusCode == http.StatusNoContent {
		return &rpcMessage{}, nil // 通知的回执：无正文
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		limited := io.LimitReader(res.Body, 2048)
		detail, _ := io.ReadAll(limited)
		text := strings.TrimSpace(string(detail))
		if strings.Contains(text, fmt.Sprintf("%d", rpcHeaderMismatchCode)) {
			return nil, fmt.Errorf("MCP HTTP %d（请求头与请求体不符）：%s", res.StatusCode, text)
		}
		return nil, fmt.Errorf("MCP HTTP %d：%s", res.StatusCode, text)
	}
	reader := io.LimitReader(res.Body, mcpHTTPMaxBodyBytes)
	ctype := strings.ToLower(res.Header.Get("Content-Type"))
	if strings.Contains(ctype, "text/event-stream") {
		return parseSSEResponse(reader)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, fmt.Errorf("MCP HTTP 响应读取失败：%w", err)
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return &rpcMessage{}, nil
	}
	var msg rpcMessage
	if err := json.Unmarshal(data, &msg); err != nil {
		return nil, fmt.Errorf("MCP HTTP 响应解析失败：%w", err)
	}
	return &msg, nil
}

// parseSSEResponse 从请求级 SSE 流里取第一条带 result / error 的 JSON-RPC 响应。
// 中间带的 notification 帧被丢弃（本层只做请求-响应；list_changed 由下一轮 tools/list 兜底）。
func parseSSEResponse(r io.Reader) (*rpcMessage, error) {
	dec := newSSEReader(r)
	for {
		event, data, err := dec.next()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil, errors.New("MCP SSE 流结束但未收到响应")
			}
			return nil, err
		}
		if event != "" && event != "message" {
			continue // 非 message 事件（如 ping）忽略
		}
		trimmed := bytes.TrimSpace(data)
		if len(trimmed) == 0 {
			continue
		}
		var msg rpcMessage
		if err := json.Unmarshal(trimmed, &msg); err != nil {
			continue // 无法解析的帧跳过（容忍 server 的非常规输出）
		}
		if msg.Error != nil || len(msg.Result) > 0 {
			return &msg, nil
		}
	}
}

func (t *httpTransport) close() mcpCloseResult {
	t.closed.Store(true)
	t.client.CloseIdleConnections()
	return mcpCloseResult{CloseConfirmed: true} // 无进程，永远确认
}

// bearerToken 解析静态 Bearer 令牌（tokenRef → dpapi 密文 → 明文）。失败安静返回空：
// 鉴权缺失由 server 的 401 暴露，不在这一层抛——否则一次配置错误会让整个管理器加载失败。
func (t *httpTransport) bearerToken() string {
	if t.cfg.Auth == nil {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(t.cfg.Auth.Kind)) {
	case "bearer", "oauth":
		// Bearer 与 OAuth 都是「Bearer 令牌进 Authorization 头」；区别只在令牌从哪来
		// （bearer 手填、oauth 走授权流程），对传输层是同一种用法。
		return t.deps.resolveToken(t.cfg.Auth.TokenRef)
	default:
		return ""
	}
}
