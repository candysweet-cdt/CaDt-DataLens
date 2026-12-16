// runtime.go：运行态读取口——把 v3 配置翻译成执行引擎要的形状。
//
// 这一组方法**刻意不挂在 Service 上**：Service 会被 App 匿名嵌入，导出方法即 Wails 绑定
// （前端并不需要「读 MCP 来源」「解密服务商 Key」这两个能力，暴露出去等于凭空多两个
// API）。Runner 用包级构造函数取，根壳把它注入给 mcp.Client 与 webtools.Service。
package toolsettings

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/mcp"
	"datalens/internal/toolconfig"
)

// Reader 执行侧读取口（不嵌入 App，不产生 Wails 绑定）。
type Reader struct{ svc *Service }

// oAuthTokenRefreshBufferSec 到期前 60 秒就视为过期：避免「刚取到的令牌发出去就失效」。
const oAuthTokenRefreshBufferSec int64 = 60

// RuntimeReader 取某服务的执行侧读取口。
func RuntimeReader(s *Service) *Reader { return &Reader{svc: s} }

// ReadToolsConfig 读取 v3 配置（文件不存在返回默认，不报错）。
// 旧版本文件按 ToolConfigGetV2 同口径留档改名，执行侧照常拿到默认配置。
func (r *Reader) ReadToolsConfig() (toolconfig.Config, error) {
	root, err := r.svc.root()
	if err != nil {
		return toolconfig.Config{}, err
	}
	cfg, diags, err := r.svc.readToolsConfig(filepath.Join(root, "tools.json"))
	if err != nil {
		return toolconfig.Config{}, err
	}
	for _, diag := range diags {
		r.svc.deps.Logf("info", "外部工具配置：%s", diag)
	}
	return cfg, nil
}

// desktopPreference 折算内置桌面执行器的偏好（写进传入配置的 DesktopGo），折算之后
// Selected 恰好表示「内置执行器是否接管 windows 这个名字」。
//
// 用户自备的 windows 来源不算内置执行器的配置：没有偏好时保持没有，不接管。
//   - 没有偏好、也没有自备来源：按默认清单预选内置执行器，开关默认开启（用户显式关过会
//     写入 enabled=false，之后按保存值走）。旧配置里已移除的 Python 执行器留下的那一行不算
//     自备来源，它勾选过的同名工具照旧继承过来；
//   - 偏好带着 selected=false：那是 Python 执行器还在时「切回 Python」留下的。没有自备来源
//     就落到内置执行器，开关与工具勾选沿用已保存的；有自备来源则保持不接管。
//
// 只改内存里的副本，是否落盘由调用方决定。
func (r *Reader) desktopPreference(cfg *toolconfig.Config) {
	d := r.svc.deps
	src, exists := cfg.Sources["windows"]
	managed := exists && d.ManagedPython != nil && d.ManagedPython(src.Command, src.Args)
	custom := exists && !managed
	switch {
	case cfg.DesktopGo == nil:
		if custom || len(d.DesktopDefaults) == 0 {
			break
		}
		names := d.DesktopDefaults
		if managed {
			names = src.EnabledTools
		}
		cfg.DesktopGo = &toolconfig.DesktopGo{Selected: true, Enabled: true, EnabledTools: names}
	case !cfg.DesktopGo.Selected && !custom:
		cfg.DesktopGo.Selected = true
	}
}

// MCPServers 把 v2 的来源翻译成 MCP 管理器吃的配置——stdio 与 http 都翻（P2 起 http 可用）。
func (r *Reader) MCPServers() (mcp.MCPConfig, error) {
	cfg, err := r.ReadToolsConfig()
	if err != nil {
		return mcp.MCPConfig{}, err
	}
	out := mcp.MCPConfig{Enabled: cfg.Enabled, MCPServers: map[string]mcp.MCPServerConfig{}}
	r.desktopPreference(&cfg)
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
	// 内置执行器接管「windows」这个名字：命令由宿主按当前可执行文件合成，配置里的那一行
	//（自备服务或旧 Python 行）这时不进运行态。
	if pref := cfg.DesktopGo; pref != nil && pref.Selected {
		build := r.svc.deps.DesktopWorker
		if build == nil {
			return mcp.MCPConfig{}, errors.New("内置桌面执行器不可用")
		}
		row, err := build(pref.EnabledTools)
		if err != nil {
			return mcp.MCPConfig{}, err
		}
		row.Enabled = &pref.Enabled
		out.DesktopGo = true
		out.DesktopOverlay = pref.Overlay
		out.MCPServers["windows"] = row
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
	toolsWriteMu.Lock()
	defer toolsWriteMu.Unlock()
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return err
	}
	r.desktopPreference(&cfg)
	active := cfg.DesktopGo != nil && cfg.DesktopGo.Selected
	if active != mcpCfg.DesktopGo {
		return errors.New("桌面执行器已在其他窗口切换，请刷新设置")
	}
	if mcpCfg.DesktopEdit != "" {
		if err := r.editDesktop(&cfg, mcpCfg); err != nil {
			return err
		}
		return toolconfig.Write(path, cfg)
	}
	next := map[string]toolconfig.Source{}
	if prev, ok := cfg.Sources["windows"]; active && ok {
		next["windows"] = prev
	}
	for name, server := range mcpCfg.MCPServers {
		if active && name == "windows" {
			continue
		}
		next[name] = toV2Source(server, cfg.Sources[name])
	}
	cfg.Sources = next
	pruneMissingTools(&cfg)
	cfg.Enabled = mcpCfg.Enabled
	return toolconfig.Write(path, cfg)
}

func pruneMissingTools(cfg *toolconfig.Config) {
	// 来源可能被删除 / 改名 / 取消勾选工具：同步裁掉引用它的能力后端，否则 Write 的
	// 严格校验会让整笔保存失败（patch 路径由 ApplyPatch 裁剪，这里是对称补口）。
	for key, slot := range cfg.Capabilities {
		kept := make([]toolconfig.Backend, 0, len(slot.Backends))
		for _, backend := range slot.Backends {
			if backend.Source == "" {
				kept = append(kept, backend)
				continue
			}
			src, ok := cfg.Sources[backend.Source]
			if ok && sourceEnablesTool(src, backend.Tool) {
				kept = append(kept, backend)
			}
		}
		slot.Backends = kept
		cfg.Capabilities[key] = slot
	}
}

// 桌面卡片的写请求（update）：开关与工具勾选存进偏好，请求里带上 windows 行的 enabled 与
// enabledTools；程序路径不存，每次由宿主解析。清空勾选只在停用期间有意义——启用时至少留一项。
func (r *Reader) editDesktop(cfg *toolconfig.Config, req mcp.MCPConfig) error {
	if req.DesktopEdit != "update" {
		return errors.New("无效的桌面执行器变更")
	}
	build := r.svc.deps.DesktopWorker
	if build == nil {
		return errors.New("内置桌面执行器不可用")
	}
	row, err := build(req.MCPServers["windows"].EnabledTools)
	if err != nil {
		return err
	}
	on := req.MCPServers["windows"].Enabled
	enabled := on != nil && *on
	if enabled && len(row.EnabledTools) == 0 {
		return errors.New("请先勾选至少一个工具")
	}
	overlay := (*bool)(nil)
	if cfg.DesktopGo != nil {
		overlay = cfg.DesktopGo.Overlay
	}
	if req.DesktopOverlay != nil {
		v := *req.DesktopOverlay
		overlay = &v
	}
	cfg.DesktopGo = &toolconfig.DesktopGo{Selected: true, Enabled: enabled, EnabledTools: row.EnabledTools, Overlay: overlay}
	return nil
}

func sourceEnablesTool(src toolconfig.Source, tool string) bool {
	for _, item := range src.EnabledTools {
		if item == tool {
			return true
		}
	}
	return false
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
			auth := &toolconfig.Auth{Kind: server.Auth.Kind, TokenRef: ref}
			// OAuth 的 clientId / 元数据 URL / 到期时间是非机密刷新输入，编辑来源时必须保留，
			// 否则下一次刷新直接报「缺少 client_id」，强制用户重新登录。
			if prev.Auth != nil && strings.EqualFold(strings.TrimSpace(prev.Auth.Kind), strings.TrimSpace(server.Auth.Kind)) {
				auth.ClientID = prev.Auth.ClientID
				auth.ClientMetadataURL = prev.Auth.ClientMetadataURL
				auth.ExpiresAt = prev.Auth.ExpiresAt
			}
			out.Auth = auth
		}
		return out
	}
	env := copyEnv(server.Env)
	if len(env) == 0 && len(prev.Env) > 0 {
		// 表单没带 env 值时保留原条目（含 dpapi 引用），避免一次保存把密钥引用抹掉。
		env = copyEnv(prev.Env)
	} else {
		for key, value := range env {
			if value == "" && prev.Env[key] != "" {
				env[key] = prev.Env[key]
			}
		}
	}
	return toolconfig.Source{
		Transport:        toolconfig.TransportStdio,
		Command:          server.Command,
		Args:             append([]string(nil), server.Args...),
		Env:              env,
		Cwd:              server.Cwd,
		Enabled:          server.Enabled,
		StartupTimeoutMs: server.StartupTimeoutMs,
		CallTimeoutMs:    server.CallTimeoutMs,
		CloseTimeoutMs:   server.CloseTimeoutMs,
		EnabledTools:     append([]string(nil), server.EnabledTools...),
		Notes:            server.Notes,
	}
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
// 与来源令牌共用 tool-keys.json + dpapi.Unseal 这一条加密链。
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
