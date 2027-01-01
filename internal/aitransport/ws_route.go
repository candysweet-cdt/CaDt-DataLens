package aitransport

// ws_route.go：仅在正式推理入口选择 WS。严格限制跨协议映射，HTTP 原配置始终不变。
// 实际握手的鉴权和路由一起参与隔离，摘要只在本进程内使用。
import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const openCodeGoBase = "https://opencode.ai/inference/go/openai/v1"

type wsRoute struct {
	request       *http.Request
	transport     http.RoundTripper
	key, cooldown string
	openCode      bool
	// DeepSeek Chat 会回传历史思考，不能在转成 Responses 全量帧时悄悄丢弃。
	thoughts map[int]string
	payload  map[string]any
	idle     time.Duration
}

func wsDigest(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func wsProjection(cfg Config, id string) (Config, bool, bool) {
	if !cfg.PreferWebSocket || cfg.PredictNext || cfg.BoundRoute || cfg.WSProfileID == "" || cfg.WSSessionID == "" ||
		(cfg.WSPurpose != "chat" && cfg.WSPurpose != "subagent") || !strings.HasPrefix(id, cfg.WSSessionID+"#") ||
		(cfg.AccountID != "" && cfg.AccountID != cfg.WSProfileID) {
		return cfg, false, false
	}
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	u, err := url.Parse(base)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(base, "?#\\") {
		return cfg, false, false
	}
	// 明文仅允许回环字面量或 localhost，不通过 DNS 解析来认定其他主机为本机。
	if u.Scheme != "https" && !(u.Scheme == "http" && (strings.EqualFold(u.Hostname(), "localhost") || net.ParseIP(u.Hostname()).IsLoopback())) {
		return cfg, false, false
	}
	isGo := !cfg.FullURL && (base == openCodeGoBase || base == "https://opencode.ai/zen/go/v1")
	if ProviderOf(cfg) != ProviderResponses && (cfg.FullURL || !strings.EqualFold(strings.TrimSpace(cfg.Provider), "openai")) {
		return cfg, false, false
	}
	// 不接受原始请求体补丁覆盖上下文、帧类型或传输语义；未知方言不猜测。
	if len(cfg.ExtraBody) > 0 || len(cfg.ReasoningBody) > 0 || validateCatalogControl(cfg.CatalogControl, cfg) != nil {
		return cfg, false, false
	}
	if ProviderOf(cfg) == ProviderOpenAI {
		if cfg.CatalogControl == nil && !cfg.Thinking && len(thinkingOffFields(cfg)) > 0 {
			return cfg, false, false
		}
		if cfg.CatalogControl != nil {
			control := *cfg.CatalogControl
			control.Protocol = "responses"
			cfg.CatalogControl = &control
		}
		cfg.Provider = "responses"
	}
	if isGo {
		cfg.BaseURL = openCodeGoBase
	} else {
		cfg.BaseURL = base
	}
	return cfg, isGo, true
}

func (w *wsTurn) route(ctx context.Context, messages []Message, tools []ToolDef) (*wsRoute, error) {
	cfg, isGo, ok := wsProjection(w.cfg, w.id)
	if !ok {
		return nil, nil
	}
	for _, m := range messages {
		if len(m.Videos) > 0 || m.ThinkingSignature != "" {
			return nil, nil
		}
	}
	endpoint, payload, err := buildWirePayload(cfg, messages, tools)
	if err != nil {
		return nil, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, nil
	}
	if err = w.t.ApplyHeaders(req, cfg, ProviderResponses, false); err != nil {
		return nil, configFailure(err)
	}
	if isGo && strings.TrimSpace(req.Header.Get("X-Opencode-Session")) == "" {
		return nil, nil
	}
	for k := range req.Header {
		if strings.HasPrefix(strings.ToLower(k), "sec-websocket-") {
			return nil, nil
		}
	}
	proxy, err := aiProxyFunc(cfg.Proxy)
	if err != nil {
		return nil, configFailure(err)
	}
	var target *url.URL
	if proxy != nil {
		target, err = proxy(req)
		if err != nil {
			return nil, configFailure(fmt.Errorf("WebSocket 代理解析失败"))
		}
	}
	if req.URL.Scheme == "http" && target != nil {
		// 不经代理发送明文 WS，也不绕过用户选择的代理改为直连。
		return nil, nil
	}
	// 固定本次实际解析出的代理，避免系统代理变化后仍命中旧连接。升级握手固定使用 HTTP/1.1。
	rt := newAIHTTPTransport(http.ProxyURL(target))
	rt.ForceAttemptHTTP2 = false
	rt.Protocols = new(http.Protocols)
	rt.Protocols.SetHTTP1(true)
	scope := wsDigest([]any{cfg.WSProfileID, cfg.Model, endpoint, w.cfg.BaseURL, w.cfg.Provider, cfg.Proxy, fmt.Sprint(target), req.Header.Get("Authorization"), req.Header.Get("X-Api-Key")})
	identity := wsDigest([]any{scope, cfg.WSPurpose, cfg.WSSessionID, req.Header})
	payload["type"] = "response.create"
	idle := 90 * time.Second
	if isGo {
		delete(payload, "stream")
		idle = 150 * time.Second
	} else {
		w.t.wsV2.prepare(req.Header, payload, identity)
	}
	// 用户显式设置的头参与隔离。服务端的临时回合提示只供重拨，不改变连接键。
	route := &wsRoute{request: req, transport: rt, key: "ai.responses/" + identity, cooldown: scope, openCode: isGo, payload: payload, idle: idle}
	if !isGo {
		w.turnRoute = w.t.wsV2.attach(req.Header, identity, cfg.WSSessionID, w.id)
	}
	if ProviderOf(w.cfg) == ProviderOpenAI && strings.Contains(strings.ToLower(cfg.Model), "deepseek") {
		route.thoughts = wsThoughts(messages)
	}
	return route, nil
}
