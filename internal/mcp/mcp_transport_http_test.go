// mcp_transport_http_test.go：Streamable HTTP 传输的端到端验证——httptest 假 MCP server，
// 覆盖 JSON 响应、请求级 SSE 响应、协议版本头回带、静态头 / Bearer 鉴权、通知回执、
// 非 https 拒绝、连续失败触发 onLost。
//
// 不用 MCP_FAKE_SERVER 子进程（那套是 stdio 的）；HTTP 直接起 httptest.Server。
package mcp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// httpFakeMCP 是 httptest 假 MCP server 的公共骨架：解一条 JSON-RPC，按 handler 回包。
type httpFakeMCP struct {
	mu       sync.Mutex
	requests []recordedHTTPReq
	// mode: "json"（直接 JSON 响应）| "sse"（text/event-stream 响应）
	mode string
	// toolCallErr 为真时 tools/call 回 JSON-RPC error
	toolCallErr bool
	// discoverable 为真时实现 server/discover（2026-07-28 新协议），握手应被跳过
	discoverable bool
	// headerMismatch 为真时 tools/call 回 400 + -32020（头体不符）
	headerMismatch bool
}

type recordedHTTPReq struct {
	method  string
	path    string
	headers http.Header
	body    map[string]any
}

func (f *httpFakeMCP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body := map[string]any{}
	_ = json.NewDecoder(r.Body).Decode(&body)
	f.mu.Lock()
	f.requests = append(f.requests, recordedHTTPReq{method: r.Method, path: r.URL.Path, headers: r.Header.Clone(), body: body})
	f.mu.Unlock()

	method, _ := body["method"].(string)
	id := body["id"]

	respond := func(result map[string]any) {
		payload := map[string]any{"jsonrpc": "2.0", "id": id, "result": result}
		data, _ := json.Marshal(payload)
		if f.mode == "sse" {
			w.Header().Set("Content-Type", "text/event-stream")
			// 先来一条无关的通知帧（应被丢弃），再发真正的响应帧
			w.Write([]byte(": keep-alive\n\n"))
			w.Write([]byte("event: message\ndata: " + `{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}` + "\n\n"))
			w.Write([]byte("event: message\ndata: " + string(data) + "\n\n"))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(data)
	}
	respondErr := func(code int, msg string) {
		payload := map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": msg}}
		data, _ := json.Marshal(payload)
		w.Header().Set("Content-Type", "application/json")
		w.Write(data)
	}

	switch method {
	case "server/discover":
		if !f.discoverable {
			respondErr(-32601, "method not found")
			return
		}
		respond(map[string]any{
			"protocolVersions": []string{"2026-07-28", "2025-06-18"},
			"capabilities":     map[string]any{"tools": map[string]any{}},
			"serverInfo":       map[string]any{"name": "new-proto-fake", "version": "9.9"},
			"instructions":     "新协议假 server",
		})
	case "initialize":
		respond(map[string]any{
			"protocolVersion": "2026-07-28",
			"capabilities":    map[string]any{},
			"serverInfo":      map[string]any{"name": "http-fake"},
			"instructions":    "远程假 server",
		})
	case "notifications/initialized":
		w.WriteHeader(http.StatusAccepted)
	case "tools/list":
		respond(map[string]any{"tools": []map[string]any{fakeTool("remote-a", "远程工具甲"), fakeTool("remote-b", "远程工具乙")}})
	case "tools/call":
		if f.headerMismatch {
			// 头体不符：400 + -32020（HeaderMismatch）
			payload := map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": -32020, "message": "header mismatch"}}
			data, _ := json.Marshal(payload)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			w.Write(data)
			return
		}
		if f.toolCallErr {
			respondErr(-32000, "远程内部错误")
			return
		}
		respond(map[string]any{"content": []map[string]any{{"type": "text", "text": "远程结果"}}, "isError": false})
	default:
		respondErr(-32601, "method not found")
	}
}

func newHTTPClientForTest(t *testing.T, mode string, mut func(*MCPServerConfig)) (*mcpClient, *httpFakeMCP, func()) {
	t.Helper()
	fake := &httpFakeMCP{mode: mode}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	cfg := MCPServerConfig{Transport: "http", URL: srv.URL + "/mcp", EnabledTools: []string{"remote-a", "remote-b"}}
	if mut != nil {
		mut(&cfg)
	}
	client := newMCPClient("remote", cfg, Deps{})
	return client, fake, srv.Close
}

func TestHTTPTransportJSON(t *testing.T) {
	client, fake, _ := newHTTPClientForTest(t, "json", nil)
	if err := client.connect(context.Background()); err != nil {
		t.Fatalf("连接失败：%v", err)
	}
	defer client.close()

	tools := client.currentTools()
	if len(tools) != 2 {
		t.Fatalf("工具数应为 2，实际 %d", len(tools))
	}
	// 每个请求都必须带 Accept: application/json, text/event-stream
	for _, r := range fake.requests {
		if r.headers.Get("Accept") != mcpHTTPAccept {
			t.Fatalf("Accept 头不符：%q", r.headers.Get("Accept"))
		}
	}
	// 协议版本头：initialize 的响应回了 2026-07-28，之后的请求应回带
	sawVersion := false
	for _, r := range fake.requests {
		if r.body["method"] == "tools/list" && r.headers.Get("MCP-Protocol-Version") == "2026-07-28" {
			sawVersion = true
		}
	}
	if !sawVersion {
		t.Fatal("tools/list 请求必须回带 MCP-Protocol-Version: 2026-07-28")
	}
}

func TestHTTPTransportSSE(t *testing.T) {
	client, _, _ := newHTTPClientForTest(t, "sse", nil)
	if err := client.connect(context.Background()); err != nil {
		t.Fatalf("SSE 连接失败：%v", err)
	}
	defer client.close()
	if n := len(client.currentTools()); n != 2 {
		t.Fatalf("SSE 响应下工具数应为 2，实际 %d", n)
	}
}

func TestHTTPTransportCallTool(t *testing.T) {
	client, _, _ := newHTTPClientForTest(t, "json", nil)
	if err := client.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer client.close()
	res, err := client.CallTool(context.Background(), "remote-a", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("调用失败：%v", err)
	}
	if !strings.Contains(res.Text, "远程结果") {
		t.Fatalf("结果文本不符：%q", res.Text)
	}
	// RPC 层错误：server 回 error 时 CallTool 报错
	client2, fake2, _ := newHTTPClientForTest(t, "json", nil)
	fake2.toolCallErr = true
	if err := client2.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer client2.close()
	if _, err := client2.CallTool(context.Background(), "remote-a", json.RawMessage(`{}`)); err == nil {
		t.Fatal("server error 应让 CallTool 报错")
	}
}

func TestHTTPTransportBearerAndHeaders(t *testing.T) {
	client, fake, _ := newHTTPClientForTest(t, "json", func(cfg *MCPServerConfig) {
		cfg.Headers = map[string]string{"X-Tenant": "acme", "Accept": "hacked/by-config"}
		cfg.Auth = &MCPServerAuth{Kind: "bearer", TokenRef: "dpapi:tok"}
	})
	// 注入 token 解析：把密文引用直接当明文（测试专用）
	client.deps.ResolveToken = func(ref string) string { return "sk-token-value" }
	if err := client.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer client.close()
	var found bool
	for _, r := range fake.requests {
		if r.body["method"] != "initialize" {
			continue
		}
		found = true
		if got := r.headers.Get("Authorization"); got != "Bearer sk-token-value" {
			t.Fatalf("Authorization 头不符：%q", got)
		}
		if got := r.headers.Get("X-Tenant"); got != "acme" {
			t.Fatalf("静态头未带上：%q", got)
		}
		if got := r.headers.Get("Accept"); got != mcpHTTPAccept {
			t.Fatalf("配置不许覆盖协议必需的 Accept 头：%q", got)
		}
	}
	if !found {
		t.Fatal("没观察到 initialize 请求")
	}
}

func TestHTTPTransportNotifyAccepted(t *testing.T) {
	client, fake, _ := newHTTPClientForTest(t, "json", nil)
	if err := client.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer client.close()
	// initialized 通知应被发出（fake 回 202），不报错
	var sawInitialized bool
	for _, r := range fake.requests {
		if r.body["method"] == "notifications/initialized" {
			sawInitialized = true
		}
	}
	if !sawInitialized {
		t.Fatal("必须发出 notifications/initialized")
	}
}

func TestHTTPTransportFailStreakTriggersLost(t *testing.T) {
	// 起一个一连接就 500 的 server，connect 失败；这里单独验证 failStreak 逻辑走
	// CallTool 路径（连接成功后 server 开始失败）。
	fake := &httpFakeMCP{mode: "json"}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	cfg := MCPServerConfig{Transport: "http", URL: srv.URL + "/mcp", EnabledTools: []string{"remote-a"}}
	client := newMCPClient("remote", cfg, Deps{})
	lost := make(chan string, 1)
	client.onLost = func(reason string) { lost <- reason }
	if err := client.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer client.close()
	// 让 server 从此回 500
	srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	})
	for i := 0; i < mcpHTTPFailStreakLimit; i++ {
		_, _ = client.CallTool(context.Background(), "remote-a", json.RawMessage(`{}`))
	}
	select {
	case <-lost:
	case <-time.After(2 * time.Second):
		t.Fatal("连续失败到阈值应触发 onLost")
	}
}

func TestValidateServerHTTP(t *testing.T) {
	base := MCPServerConfig{Transport: "http", URL: "https://api.example.com/mcp"}
	if err := ValidateServer("remote", base); err != nil {
		t.Fatalf("合法 https 来源应通过：%v", err)
	}
	// http 回环允许
	loop := MCPServerConfig{Transport: "http", URL: "http://127.0.0.1:8080/mcp"}
	if err := ValidateServer("remote", loop); err != nil {
		t.Fatalf("http 回环应通过：%v", err)
	}
	// http 非回环拒绝
	plain := MCPServerConfig{Transport: "http", URL: "http://api.example.com/mcp"}
	if err := ValidateServer("remote", plain); err == nil {
		t.Fatal("非 https 远程来源应被拒")
	}
	// 缺 URL 拒绝
	if err := ValidateServer("remote", MCPServerConfig{Transport: "http"}); err == nil {
		t.Fatal("缺 URL 应被拒")
	}
	// URL 带账号密码拒绝
	if err := ValidateServer("remote", MCPServerConfig{Transport: "http", URL: "https://u:p@x/mcp"}); err == nil {
		t.Fatal("URL 带账号密码应被拒")
	}
	// 前缀绕过：127.0.0.1.evil.com 不是回环
	if err := ValidateServer("remote", MCPServerConfig{Transport: "http", URL: "http://127.0.0.1.evil.com/mcp"}); err == nil {
		t.Fatal("127.0.0.1.evil.com 应被拒（前缀绕过）")
	}
}

func TestHTTPTransportRedirectBlocked(t *testing.T) {
	// 目标返回 302 指向别处：不跟随（防跳内网），按非 2xx 报错
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example.com/mcp", http.StatusFound)
	}))
	defer srv.Close()
	cfg := MCPServerConfig{Transport: "http", URL: srv.URL, EnabledTools: []string{"x"}}
	client := newMCPClient("r", cfg, Deps{})
	if err := client.connect(context.Background()); err == nil {
		t.Fatal("重定向不应被跟随，应报错")
	}
	client.close()
}

// ---- 双协议协商与强制请求头（2026-07-28 修订）----

// 新协议：server 实现 server/discover → 跳过握手，直接 tools/list；
// 每 POST 带 Mcp-Method，tools/call 带 Mcp-Name，params._meta 带协议版本。
func TestHTTPTransportNewProtocolSkipsHandshake(t *testing.T) {
	fake := &httpFakeMCP{mode: "json", discoverable: true}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	cfg := MCPServerConfig{Transport: "http", URL: srv.URL + "/mcp", EnabledTools: []string{"remote-a"}}
	client := newMCPClient("remote", cfg, Deps{})
	if err := client.connect(context.Background()); err != nil {
		t.Fatalf("连接失败：%v", err)
	}
	defer client.close()

	if len(client.currentTools()) != 2 {
		t.Fatalf("新协议下工具数应为 2，实际 %d", len(client.currentTools()))
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	for _, r := range fake.requests {
		m, _ := r.body["method"].(string)
		if m == "initialize" || m == "notifications/initialized" {
			t.Fatalf("新协议不允许出现 %s（握手已删除）", m)
		}
		// 每 POST 必带 Mcp-Method，且与请求体一致
		if r.headers.Get("Mcp-Method") != m {
			t.Fatalf("%s 的 Mcp-Method 头不符：%q", m, r.headers.Get("Mcp-Method"))
		}
		// 每 POST 必带 MCP-Protocol-Version（探测带 2026-07-28，协商后仍回带）
		if r.headers.Get("MCP-Protocol-Version") != "2026-07-28" {
			t.Fatalf("%s 的 MCP-Protocol-Version 头不符：%q", m, r.headers.Get("MCP-Protocol-Version"))
		}
	}
	// tools/call 必带 Mcp-Name（见下一个测试）
	// params._meta 必须带协议版本与 clientInfo（新协议无握手，每请求自带）
	var sawMeta bool
	for _, r := range fake.requests {
		if r.body["method"] == "tools/list" {
			params, _ := r.body["params"].(map[string]any)
			meta, _ := params["_meta"].(map[string]any)
			if meta == nil || meta["protocolVersion"] != "2026-07-28" {
				t.Fatalf("tools/list 的 _meta.protocolVersion 不符：%+v", params)
			}
			if _, ok := meta["clientInfo"].(map[string]any); !ok {
				t.Fatalf("tools/list 的 _meta.clientInfo 缺失：%+v", meta)
			}
			sawMeta = true
		}
	}
	if !sawMeta {
		t.Fatal("未记录到 tools/list 请求")
	}
}

// 新协议下 tools/call 必带 Mcp-Name 头。
func TestHTTPTransportNewProtocolCallNameHeader(t *testing.T) {
	fake := &httpFakeMCP{mode: "json", discoverable: true}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	cfg := MCPServerConfig{Transport: "http", URL: srv.URL + "/mcp", EnabledTools: []string{"remote-a"}}
	client := newMCPClient("remote", cfg, Deps{})
	if err := client.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer client.close()
	if _, err := client.callTool(context.Background(), "remote-a", json.RawMessage(`{"x":1}`), false); err != nil {
		t.Fatalf("调用失败：%v", err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	for _, r := range fake.requests {
		if r.body["method"] == "tools/call" {
			if r.headers.Get("Mcp-Name") != "remote-a" {
				t.Fatalf("tools/call 必带 Mcp-Name: remote-a，实际 %q", r.headers.Get("Mcp-Name"))
			}
			return
		}
	}
	t.Fatal("未记录到 tools/call 请求")
}

// 头体不符（server 回 400 + -32020）必须显式报错，不能被吞成普通 HTTP 错误。
func TestHTTPTransportHeaderMismatch(t *testing.T) {
	fake := &httpFakeMCP{mode: "json", discoverable: true, headerMismatch: true}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	cfg := MCPServerConfig{Transport: "http", URL: srv.URL + "/mcp", EnabledTools: []string{"remote-a"}}
	client := newMCPClient("remote", cfg, Deps{})
	if err := client.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer client.close()
	_, err := client.callTool(context.Background(), "remote-a", json.RawMessage(`{}`), false)
	if err == nil {
		t.Fatal("头体不符应报错")
	}
	if !strings.Contains(err.Error(), "请求头与请求体不符") {
		t.Fatalf("错误信息应标注头体不符：%v", err)
	}
}

// 老 server（discover 回 -32601）：回退老握手，initialize 照常走通。
func TestHTTPTransportLegacyFallbackAfterDiscoverMiss(t *testing.T) {
	client, fake, _ := newHTTPClientForTest(t, "json", nil)
	if err := client.connect(context.Background()); err != nil {
		t.Fatalf("回退连接失败：%v", err)
	}
	defer client.close()
	if len(client.currentTools()) != 2 {
		t.Fatal("回退后工具列表应可用")
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	sawDiscover, sawInit := false, false
	for _, r := range fake.requests {
		switch r.body["method"] {
		case "server/discover":
			sawDiscover = true
		case "initialize":
			sawInit = true
		}
	}
	if !sawDiscover || !sawInit {
		t.Fatalf("应先探测 discover 再回退 initialize：discover=%v init=%v", sawDiscover, sawInit)
	}
}
