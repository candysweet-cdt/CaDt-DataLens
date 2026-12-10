// Package mcpauth 实现远程 MCP 来源的 OAuth 2.1 授权流程（本应用作为公共客户端）。
//
// 覆盖的规范：
//   - 授权服务器发现（RFC 8414）：/.well-known/oauth-authorization-server
//   - 动态客户端注册（RFC 7591）：POST registration_endpoint
//   - 授权码 + PKCE（RFC 7636，S256 强制）：授权码流程的公共客户端必须用 PKCE
//   - 环回重定向（RFC 8252 §7.3）：只监听 127.0.0.1 的随机端口，收到一次回调即关
//   - 资源指示（RFC 8707）：把 MCP 端点 URL 作为 resource 参数，令牌只对该资源有效
//
// 本包只做「协议」，不碰存储与 UI：令牌的加密落库由宿主（根壳 + toolsettings）完成，
// 打开浏览器由注入的 OpenURL 完成。这样它是一个可单测（httptest 假授权服务器）的纯引擎。
//
// 安全要点（都在这里收口，不散到调用方）：
//   - PKCE 强制 S256；code_verifier 只在内存里活到换 token，不落地、不写日志；
//   - state 随机 + 校验，防 CSRF 与串码；
//   - 环回监听只绑 127.0.0.1（不绑 0.0.0.0），一次有效请求后立即关；
//   - 校验发现结果里的 issuer 与端点均为 https（回环测试除外）；
//   - 令牌刷新（refresh_token）同样走 POST，凭据不进 URL。
package mcpauth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Metadata 授权服务器元数据（RFC 8414 的子集，够 OAuth 2.1 授权码流程用）。
type Metadata struct {
	Issuer                string   `json:"issuer"`
	AuthorizationEndpoint string   `json:"authorization_endpoint"`
	TokenEndpoint         string   `json:"token_endpoint"`
	RegistrationEndpoint  string   `json:"registration_endpoint,omitempty"`
	ScopesSupported       []string `json:"scopes_supported,omitempty"`
	GrantTypesSupported   []string `json:"grant_types_supported,omitempty"`
	CodeChallengeMethods  []string `json:"code_challenge_methods_supported,omitempty"`
	// ClientIDMetadataSupported 表示授权服务器支持 CIMD（Client ID Metadata
	// Documents，2026-07-28 首选；DCR 已在该版被弃用，仅作兼容回退）。
	ClientIDMetadataSupported bool `json:"client_id_metadata_document_supported,omitempty"`
}

// ClientCredentials 动态注册得到的客户端身份（公共客户端：无 secret）。
type ClientCredentials struct {
	ClientID string `json:"client_id"`
	// ClientSecret 只有 confidential 客户端才有；公共客户端为空。
	ClientSecret string `json:"client_secret,omitempty"`
}

// Token 一次授权/刷新得到的令牌集。
type Token struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type,omitempty"`
	RefreshToken string `json:"refresh_token,omitempty"`
	ExpiresIn    int    `json:"expires_in,omitempty"`
	Scope        string `json:"scope,omitempty"`
	// ExpiresAt 是本地计算的到期时间（unix 秒）；0 = 未知。
	ExpiresAt int64 `json:"expires_at,omitempty"`
}

// Deps 注入的网络与副作用。空即降级：HTTPClient 空 = 默认客户端；OpenURL 空 = 不打开浏览器
// （测试直接拿 AuthorizeURL 自己打）。
type Deps struct {
	HTTPClient *http.Client
	OpenURL    func(string) error
	Logf       func(level, format string, args ...any)
	// Now 便于测试注入时钟；空用 time.Now。
	Now func() time.Time
	// ListenAddr 环回监听地址（默认 127.0.0.1:0）。测试可固定端口。
	ListenAddr string
	// ClientMetadataURL 是本客户端的 CIMD 元数据文档 URL（2026-07-28 首选）：
	// 授权服务器支持 CIMD 时直接把它当 client_id（文档由应用发行方托管，声明
	// redirect_uris 等客户端身份），跳过动态注册。空 = 走 DCR 回退。
	ClientMetadataURL string
}

func (d Deps) client() *http.Client {
	if d.HTTPClient != nil {
		return d.HTTPClient
	}
	return &http.Client{Timeout: 30 * time.Second}
}

func (d Deps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d Deps) logf(level, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}

// Discover 按 RFC 8414 发现授权服务器元数据。先试 OAuth 专用 well-known，失败再试
// OpenID Connect 的 openid-configuration（很多授权服务器只发后者）。
func Discover(ctx context.Context, mcpServerURL string, deps Deps) (Metadata, error) {
	u, err := url.Parse(strings.TrimSpace(mcpServerURL))
	if err != nil || u.Host == "" {
		return Metadata{}, fmt.Errorf("MCP 端点 URL 无效：%v", mcpServerURL)
	}
	base := u.Scheme + "://" + u.Host
	if err := requireSecureEndpoint(u, deps); err != nil {
		return Metadata{}, err
	}
	candidates := []string{
		base + "/.well-known/oauth-authorization-server",
		base + "/.well-known/openid-configuration",
	}
	var lastErr error
	for _, endpoint := range candidates {
		meta, err := fetchMetadata(ctx, endpoint, deps)
		if err == nil {
			return meta, nil
		}
		lastErr = err
	}
	return Metadata{}, fmt.Errorf("未发现授权服务器元数据：%w", lastErr)
}

func fetchMetadata(ctx context.Context, endpoint string, deps Deps) (Metadata, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return Metadata{}, err
	}
	req.Header.Set("Accept", "application/json")
	res, err := deps.client().Do(req)
	if err != nil {
		return Metadata{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return Metadata{}, fmt.Errorf("%s 返回 %d", endpoint, res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return Metadata{}, err
	}
	var meta Metadata
	if err := json.Unmarshal(body, &meta); err != nil {
		return Metadata{}, fmt.Errorf("元数据不是合法 JSON：%w", err)
	}
	if meta.AuthorizationEndpoint == "" || meta.TokenEndpoint == "" {
		return Metadata{}, errors.New("元数据缺少 authorization/token 端点")
	}
	// 端点必须是 https（测试回环例外）：防止被引到明文端点泄露授权码。
	for _, ep := range []string{meta.AuthorizationEndpoint, meta.TokenEndpoint, meta.RegistrationEndpoint} {
		if ep == "" {
			continue
		}
		pu, err := url.Parse(ep)
		if err != nil {
			return Metadata{}, fmt.Errorf("端点 URL 无效：%s", ep)
		}
		if err := requireSecureEndpoint(pu, deps); err != nil {
			return Metadata{}, err
		}
	}
	// PKCE 支持性：若声明了 code_challenge_methods 却不含 S256，视为不安全（OAuth 2.1 要求 S256）。
	if len(meta.CodeChallengeMethods) > 0 {
		ok := false
		for _, m := range meta.CodeChallengeMethods {
			if strings.EqualFold(m, "S256") {
				ok = true
			}
		}
		if !ok {
			return Metadata{}, errors.New("授权服务器不支持 PKCE S256（OAuth 2.1 要求）")
		}
	}
	return meta, nil
}

// Register 动态客户端注册（RFC 7591）。redirectURI 是环回回调地址。
func Register(ctx context.Context, meta Metadata, redirectURI, clientName string, deps Deps) (ClientCredentials, error) {
	if meta.RegistrationEndpoint == "" {
		return ClientCredentials{}, errors.New("授权服务器不支持动态客户端注册，请手动配置客户端")
	}
	payload := map[string]any{
		"client_name":                clientName,
		"redirect_uris":              []string{redirectURI},
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": "none", // 公共客户端（环回 + PKCE）
	}
	data, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, meta.RegistrationEndpoint, strings.NewReader(string(data)))
	if err != nil {
		return ClientCredentials{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res, err := deps.client().Do(req)
	if err != nil {
		return ClientCredentials{}, fmt.Errorf("客户端注册请求失败：%w", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != http.StatusCreated && res.StatusCode != http.StatusOK {
		return ClientCredentials{}, fmt.Errorf("客户端注册失败（%d）：%s", res.StatusCode, strings.TrimSpace(string(body)))
	}
	var creds ClientCredentials
	if err := json.Unmarshal(body, &creds); err != nil {
		return ClientCredentials{}, fmt.Errorf("注册响应不是合法 JSON：%w", err)
	}
	if creds.ClientID == "" {
		return ClientCredentials{}, errors.New("注册响应缺少 client_id")
	}
	return creds, nil
}

// resolveCredentials 按首选级拿客户端身份：CIMD（2026-07-28 首选，client_id =
// 元数据文档 URL，免注册）→ DCR（RFC 7591，已弃用，仅兼容回退）→ 报错。
func resolveCredentials(ctx context.Context, meta Metadata, redirectURI, clientName string, deps Deps) (ClientCredentials, error) {
	if mdURL := strings.TrimSpace(deps.ClientMetadataURL); mdURL != "" && meta.ClientIDMetadataSupported {
		if err := validateClientMetadataURL(mdURL, deps); err != nil {
			return ClientCredentials{}, err
		}
		deps.logf("info", "授权服务器支持 CIMD，client_id = 元数据文档 URL（跳过动态注册）")
		return ClientCredentials{ClientID: mdURL}, nil
	}
	if meta.ClientIDMetadataSupported && strings.TrimSpace(deps.ClientMetadataURL) == "" {
		deps.logf("warn", "授权服务器支持 CIMD 但未配置客户端元数据文档 URL，回退动态注册")
	}
	return Register(ctx, meta, redirectURI, clientName, deps)
}

// validateClientMetadataURL CIMD 的 client_id 必须是 https URL（回环例外供测试）：
// 授权服务器会直接抓取这个地址读客户端身份，非 https 会被中间人篡改身份。
func validateClientMetadataURL(raw string, deps Deps) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return fmt.Errorf("客户端元数据文档 URL 无效：%s", raw)
	}
	return requireSecureEndpoint(u, deps)
}

// PKCEPair 生成 code_verifier 与 S256 的 code_challenge。
func PKCEPair() (verifier, challenge string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	verifier = base64.RawURLEncoding.EncodeToString(buf)
	sum := sha256.Sum256([]byte(verifier))
	challenge = base64.RawURLEncoding.EncodeToString(sum[:])
	return verifier, challenge, nil
}

// randomState 生成 state（CSRF 防护）。
func randomState() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// AuthorizeURL 构造授权请求 URL（含 PKCE 与 state，resource 绑到 MCP 端点）。
func AuthorizeURL(meta Metadata, clientID, redirectURI, state, challenge, resource string) (string, error) {
	u, err := url.Parse(meta.AuthorizationEndpoint)
	if err != nil {
		return "", fmt.Errorf("授权端点无效：%w", err)
	}
	q := u.Query()
	q.Set("response_type", "code")
	q.Set("client_id", clientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("state", state)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	if resource != "" {
		q.Set("resource", resource)
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// Exchange 用授权码换令牌（公共客户端：不带 secret，带 code_verifier）。
func Exchange(ctx context.Context, meta Metadata, clientID, code, redirectURI, verifier, resource string, deps Deps) (Token, error) {
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("redirect_uri", redirectURI)
	form.Set("client_id", clientID)
	form.Set("code_verifier", verifier)
	if resource != "" {
		form.Set("resource", resource)
	}
	return postToken(ctx, meta.TokenEndpoint, form, deps)
}

// Refresh 用 refresh_token 换新令牌。空 refresh_token 报错。
func Refresh(ctx context.Context, meta Metadata, clientID, refreshToken, resource string, deps Deps) (Token, error) {
	if strings.TrimSpace(refreshToken) == "" {
		return Token{}, errors.New("缺少 refresh_token，无法刷新")
	}
	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", refreshToken)
	form.Set("client_id", clientID)
	if resource != "" {
		form.Set("resource", resource)
	}
	return postToken(ctx, meta.TokenEndpoint, form, deps)
}

func postToken(ctx context.Context, endpoint string, form url.Values, deps Deps) (Token, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return Token{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	res, err := deps.client().Do(req)
	if err != nil {
		return Token{}, fmt.Errorf("令牌端点请求失败：%w", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return Token{}, fmt.Errorf("令牌端点返回 %d：%s", res.StatusCode, strings.TrimSpace(string(body)))
	}
	var tok Token
	if err := json.Unmarshal(body, &tok); err != nil {
		return Token{}, fmt.Errorf("令牌响应不是合法 JSON：%w", err)
	}
	if tok.AccessToken == "" {
		return Token{}, errors.New("令牌响应缺少 access_token")
	}
	if tok.ExpiresIn > 0 {
		tok.ExpiresAt = deps.now().Unix() + int64(tok.ExpiresIn)
	}
	return tok, nil
}

// requireSecureEndpoint 端点必须 https；http 仅允许回环（测试/本地自建授权服务器）。
func requireSecureEndpoint(u *url.URL, deps Deps) error {
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		if isLoopbackHostname(u.Hostname()) {
			return nil
		}
		return fmt.Errorf("OAuth 端点只支持 https（http 仅限回环）：%s", u.String())
	default:
		return fmt.Errorf("OAuth 端点只支持 http/https：%s", u.String())
	}
}

func isLoopbackHostname(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "[::1]" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return false
}
