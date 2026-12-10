// runtime.go：运行态读取口——把 v2 配置翻译成执行引擎要的形状。
//
// 这一组方法**刻意不挂在 Service 上**：Service 会被 App 匿名嵌入，导出方法即 Wails 绑定
// （前端并不需要「读 MCP 来源」「解密 DeepSeek Key」这两个能力，暴露出去等于凭空多两个
// API）。Runner 用包级构造函数取，根壳把它注入给 mcp.Client 与 webtools.Service。
package toolsettings

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/mcp"
	"datalens/internal/toolconfig"
	"datalens/internal/webtools"
)

// Reader 执行侧读取口（不嵌入 App，不产生 Wails 绑定）。
type Reader struct{ svc *Service }

// oAuthTokenRefreshBufferSec 到期前 60 秒就视为过期：避免「刚取到的令牌发出去就失效」。
const oAuthTokenRefreshBufferSec int64 = 60

// RuntimeReader 取某服务的执行侧读取口。
func RuntimeReader(s *Service) *Reader { return &Reader{svc: s} }

// ReadToolsConfig 读取 v2 配置（文件不存在返回默认，不报错）。
func (r *Reader) ReadToolsConfig() (toolconfig.Config, error) {
	root, err := r.svc.root()
	if err != nil {
		return toolconfig.Config{}, err
	}
	return toolconfig.Read(filepath.Join(root, "tools.json"))
}

// MCPServers 把 v2 的来源翻译成 MCP 管理器吃的配置——stdio 与 http 都翻（P2 起 http 可用）。
func (r *Reader) MCPServers() (mcp.MCPConfig, error) {
	cfg, err := r.ReadToolsConfig()
	if err != nil {
		return mcp.MCPConfig{}, err
	}
	out := mcp.MCPConfig{Enabled: cfg.Enabled, MCPServers: map[string]mcp.MCPServerConfig{}}
	for name, src := range cfg.Sources {
		if src.Transport == toolconfig.TransportHTTP {
			out.MCPServers[name] = mcp.MCPServerConfig{
				Transport:        "http",
				URL:              src.URL,
				Headers:          copyEnv(src.Headers),
				Auth:             toMCPAuth(src.Auth),
				Enabled:          src.Enabled,
				StartupTimeoutMs: src.StartupTimeoutMs,
				CallTimeoutMs:    src.CallTimeoutMs,
				CloseTimeoutMs:   src.CloseTimeoutMs,
				EnabledTools:     append([]string(nil), src.EnabledTools...),
				Notes:            src.Notes,
			}
			continue
		}
		out.MCPServers[name] = mcp.MCPServerConfig{
			Transport:        "stdio",
			Command:          src.Command,
			Args:             append([]string(nil), src.Args...),
			Env:              copyEnv(src.Env),
			Cwd:              src.Cwd,
			Enabled:          src.Enabled,
			StartupTimeoutMs: src.StartupTimeoutMs,
			CallTimeoutMs:    src.CallTimeoutMs,
			CloseTimeoutMs:   src.CloseTimeoutMs,
			EnabledTools:     append([]string(nil), src.EnabledTools...),
			Notes:            src.Notes,
		}
	}
	return out, nil
}

// toMCPAuth 把 v2 的 Auth 翻成 mcp 包认识的形状（两者字段一致，这里只做 nil 安全拷贝）。
func toMCPAuth(a *toolconfig.Auth) *mcp.MCPServerAuth {
	if a == nil || strings.TrimSpace(a.Kind) == "" {
		return nil
	}
	return &mcp.MCPServerAuth{Kind: a.Kind, TokenRef: a.TokenRef}
}

// MCPServersSave 把编辑后的 MCP 配置写回 v2 来源（stdio 与 http 都写）。
//
// P2 起 http 也能在这里编辑：前端「工具来源」列表统一展示 stdio/http，编辑器按 transport
// 切换字段组。capabilities / builtinProviders 原样保留（本方法只拥有 sources 这一块）。
func (r *Reader) MCPServersSave(mcpCfg mcp.MCPConfig) error {
	root, err := r.svc.root()
	if err != nil {
		return err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return err
	}
	next := map[string]toolconfig.Source{}
	for name, server := range mcpCfg.MCPServers {
		next[name] = toV2Source(server, cfg.Sources[name])
	}
	cfg.Sources = next
	cfg.Enabled = mcpCfg.Enabled
	return toolconfig.Write(path, cfg)
}

// toV2Source 把 MCPServerConfig 翻成 v2 Source。prev 提供已有凭据引用（Auth.TokenRef 留空时保持原值）。
func toV2Source(server mcp.MCPServerConfig, prev toolconfig.Source) toolconfig.Source {
	if strings.EqualFold(strings.TrimSpace(server.Transport), "http") {
		out := toolconfig.Source{
			Transport:        toolconfig.TransportHTTP,
			URL:              server.URL,
			Enabled:          server.Enabled,
			StartupTimeoutMs: server.StartupTimeoutMs,
			CallTimeoutMs:    server.CallTimeoutMs,
			CloseTimeoutMs:   server.CloseTimeoutMs,
			EnabledTools:     append([]string(nil), server.EnabledTools...),
			Notes:            server.Notes,
		}
		if len(server.Headers) > 0 {
			out.Headers = copyEnv(server.Headers)
		}
		if server.Auth != nil && strings.TrimSpace(server.Auth.Kind) != "" && server.Auth.Kind != "none" {
			// TokenRef 留空 = 保持原值（前端掩码视图拿不到引用，清空走清 token 的路径）。
			ref := server.Auth.TokenRef
			if strings.TrimSpace(ref) == "" && prev.Auth != nil {
				ref = prev.Auth.TokenRef
			}
			out.Auth = &toolconfig.Auth{Kind: server.Auth.Kind, TokenRef: ref}
		}
		return out
	}
	return toolconfig.Source{
		Transport:        toolconfig.TransportStdio,
		Command:          server.Command,
		Args:             append([]string(nil), server.Args...),
		Env:              copyEnv(server.Env),
		Cwd:              server.Cwd,
		Enabled:          server.Enabled,
		StartupTimeoutMs: server.StartupTimeoutMs,
		CallTimeoutMs:    server.CallTimeoutMs,
		CloseTimeoutMs:   server.CloseTimeoutMs,
		EnabledTools:     append([]string(nil), server.EnabledTools...),
		Notes:            server.Notes,
	}
}

// BuiltinProvider 解析某能力要用的 DeepSeek 账号（含解密后的明文 Key）。
//
// 与 v1 的 RequireProvider 同口径：来源不是内置 DeepSeek、账号不存在 / 已停用、
// 没配 Key，都给出可读错误——执行侧据此拒绝发请求，而不是带着空 Key 打上游。
func (r *Reader) BuiltinProvider(capability string) (webtools.Provider, error) {
	key := strings.ToLower(strings.TrimSpace(capability))
	label := toolconfig.CapabilityLabels[key]
	if label == "" {
		label = key
	}
	cfg, err := r.ReadToolsConfig()
	if err != nil {
		return webtools.Provider{}, err
	}
	binding, ok := cfg.Capabilities[key]
	if !ok || binding.Mode != toolconfig.ModeBuiltin || binding.Builtin != toolconfig.BuiltinDeepSeek {
		return webtools.Provider{}, fmt.Errorf("「%s」的来源不是内置 DeepSeek（应用页面 → 外部工具）", label)
	}
	provider, ok := cfg.BuiltinProviders[binding.ProviderID]
	if !ok {
		return webtools.Provider{}, fmt.Errorf("「%s」绑定的 DeepSeek 账号不存在，请在外部工具页重新选择", label)
	}
	if !provider.Enabled {
		return webtools.Provider{}, fmt.Errorf("「%s」绑定的 DeepSeek 账号「%s」未启用", label, provider.Name)
	}
	if strings.TrimSpace(provider.KeyRef) == "" {
		return webtools.Provider{}, fmt.Errorf("「%s」绑定的 DeepSeek 账号「%s」尚未填写 API Key", label, provider.Name)
	}
	if r.svc.deps.Unseal == nil {
		return webtools.Provider{}, fmt.Errorf("当前平台不支持加密存储，无法读取「%s」的 API Key", label)
	}
	refID := strings.TrimPrefix(provider.KeyRef, "dpapi:")
	store, err := readKeyStore(r.svc.keyStorePath())
	if err != nil {
		return webtools.Provider{}, err
	}
	sealed, ok := store[refID]
	if !ok || strings.TrimSpace(sealed) == "" {
		return webtools.Provider{}, fmt.Errorf("「%s」的 API Key 密文丢失（凭据文件里没有 %s），请重新填写", label, refID)
	}
	plain, err := r.svc.deps.Unseal(sealed, "CaDt-DataLens 外部工具凭据："+provider.ID)
	if err != nil {
		return webtools.Provider{}, fmt.Errorf("「%s」的 API Key 无法解密（可能来自其他电脑或 Windows 用户），请重新填写", label)
	}
	baseURL := strings.TrimSpace(provider.BaseURL)
	if baseURL == "" {
		baseURL = webtools.DefaultProviderBaseURL
	}
	return webtools.Provider{
		ID:      provider.ID,
		Name:    provider.Name,
		Enabled: true,
		BaseURL: baseURL,
		APIKey:  plain,
	}, nil
}

func copyEnv(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// ResolveToken 把凭据引用（dpapi:<id>）解析成明文令牌，供远程 MCP 的 Bearer 鉴权使用。
// 失败安静返回空串：鉴权缺失由 server 的 401 暴露，不该在这里抛错让整个管理器加载失败。
// 与 BuiltinProvider 共用 tool-keys.json + dpapi.Unseal 这一条加密链。
func (r *Reader) ResolveToken(tokenRef string) string {
	ref := strings.TrimSpace(tokenRef)
	if ref == "" {
		return ""
	}
	id := strings.TrimPrefix(ref, "dpapi:")
	if id == ref { // 不是 dpapi: 引用（明文/畸形）：不认
		return ""
	}
	// OAuth 令牌的自动续期：来源绑定的 access_token 过期（或临近过期）时先用
	// refresh_token 静默刷新再解密返回；刷新失败回落旧值（由 server 的 401 暴露）。
	if sourceID, ok := strings.CutPrefix(id, "source-"); ok {
		if plain := r.resolveSourceTokenWithRefresh(sourceID); plain != "" {
			return plain
		}
	}
	if r.svc.deps.Unseal == nil {
		return ""
	}
	store, err := readKeyStore(r.svc.keyStorePath())
	if err != nil {
		return ""
	}
	sealed, ok := store[id]
	if !ok || strings.TrimSpace(sealed) == "" {
		return ""
	}
	plain, err := r.svc.deps.Unseal(sealed, "CaDt-DataLens 外部工具凭据："+id)
	if err != nil {
		return ""
	}
	return plain
}

// resolveSourceTokenWithRefresh OAuth access_token 的按需续期。并发请求同时发现
// 过期时用互斥串行化（第一个刷新落库，其余直接读新值），避免对授权服务器打刷新风暴。
func (r *Reader) resolveSourceTokenWithRefresh(sourceID string) string {
	cfg, err := r.ReadToolsConfig()
	if err != nil {
		return ""
	}
	src, ok := cfg.Sources[sourceID]
	if !ok || src.Auth == nil || src.Auth.Kind != toolconfig.AuthOAuth {
		return ""
	}
	// 只在过期（或 60 秒缓冲内到期）时刷新；ExpiresAt=0 表示未知，不自动刷
	//（拿旧值请求，401 时用户重新授权）。
	if src.Auth.ExpiresAt > 0 && time.Now().Unix() < src.Auth.ExpiresAt-oAuthTokenRefreshBufferSec {
		return ""
	}
	r.svc.oauthMu.Lock()
	defer r.svc.oauthMu.Unlock()
	// 拿到锁后重读配置：可能别的请求刚刷新完。
	cfg, err = r.ReadToolsConfig()
	if err != nil {
		return ""
	}
	if src, ok := cfg.Sources[sourceID]; ok && src.Auth != nil && src.Auth.ExpiresAt > 0 && time.Now().Unix() < src.Auth.ExpiresAt-oAuthTokenRefreshBufferSec {
		return ""
	}
	refreshCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	tok, err := r.svc.refreshSourceToken(refreshCtx, sourceID)
	if err != nil {
		r.svc.deps.Logf("warn", "OAuth 令牌自动刷新失败（来源 %s）：%v", sourceID, err)
		return ""
	}
	return tok.AccessToken
}
