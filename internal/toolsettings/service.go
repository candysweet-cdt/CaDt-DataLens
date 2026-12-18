// service.go：外部工具配置 v3 的服务层——文件位置、旧版留档、读写与补丁。
//
// 分层位置：toolconfig（L0 纯数据）之上、组合根之下的 L2 绑定层。它负责三件只有
// 「知道全局环境」才能做的事：
//
//  1. 定位文件（应用数据目录 / tools.json、/tool-keys.json）
//  2. 读到旧版本（v2 或旧形状）时把文件留档改名，按默认配置启动（v3 不写迁移函数）
//  3. 把明文 Key / 令牌交给 dpapi 加密后存进独立的凭据文件（配置里只留 dpapi:<id> 引用）
package toolsettings

import (
	"context"
	crand "crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	"datalens/internal/mcp"
	"datalens/internal/mcpauth"
	"datalens/internal/toolconfig"
)

// ===== 依赖与 Service 定义 =====
// Deps 服务依赖（全部由根壳注入；必需项在 New 里 fail-fast）。
type Deps struct {
	// DesktopWorker 按勾选清单生成内置桌面执行器的来源行；DesktopDefaults 是它默认勾选的工具
	// （非 Windows 平台为空，表示没有这个入口）。
	DesktopWorker   func([]string) (mcp.MCPServerConfig, error)
	DesktopDefaults []string
	// ManagedPython 识别 tools.json 里已移除的 Python 执行器留下的来源行：它与用户自备的
	// windows 服务要区别对待，前者由内置执行器接管，后者照旧按用户配置运行。
	ManagedPython func(string, []string) bool
	// Root 返回应用数据目录；不可用时返回空串（读写会给出与 appdata.ErrNoRoot 同口径的错误）。
	Root func() string
	// Seal 加密一条明文（dpapi.Protect）；nil = 当前平台不支持加密存储。
	Seal func(plain, description string) (string, error)
	// Unseal 解密一条密文（dpapi.Unprotect）；nil = 该平台不能解密，执行侧按「缺少 Key」报错。
	Unseal func(stored, description string) (string, error)
	// Logf 诊断日志；nil = 丢弃。
	Logf func(level string, format string, args ...any)
}

// Service 是嵌入 *App 的绑定服务：导出方法即前端可调方法。
type Service struct {
	deps Deps
	// oauthFlows 进行中的 OAuth 授权（flowID → *mcpauth.Flow）。两段式 Begin/Finish 之间
	// 需要把 PKCE verifier 与环回监听留在后端（不能交给页面）。
	oauthMu    sync.Mutex
	oauthFlows map[string]*mcpauth.Flow
}

// ===== 构造与根目录 =====
// New 构造服务。Root 缺失直接 panic（与 storage.New / wipeguard.New 同一口径：
// Go 的 Deps 零值是 nil，漏填能编译通过、运行期静默失效）。
func New(deps Deps) *Service {
	if deps.Root == nil {
		panic("[toolsettings] Deps.Root 未注入")
	}
	if deps.Logf == nil {
		deps.Logf = func(string, string, ...any) {}
	}
	return &Service{deps: deps, oauthFlows: map[string]*mcpauth.Flow{}}
}

func (s *Service) root() (string, error) {
	root := strings.TrimSpace(s.deps.Root())
	if root == "" {
		return "", errors.New("无法定位应用数据目录")
	}
	return root, nil
}

// ===== 工具配置读取 =====
// ToolsConfigGetV2 读取 v3 配置（文件不存在时返回默认配置，不写盘）。
// migrated=false 表示 tools.json 尚未生成。旧版本文件会被留档改名（见 readToolsConfig），
// 并在 diags 里给出可展示的说明。
func (s *Service) ToolsConfigGetV2() (map[string]interface{}, error) {
	root, err := s.root()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(root, "tools.json")
	cfg, diags, err := s.readToolsConfig(path)
	if err != nil {
		return nil, err
	}
	_, statErr := os.Stat(path)
	return map[string]interface{}{
		"config":        cfg,
		"migrated":      statErr == nil,
		"keyStore":      s.hasKeyStore(),
		"diags":         diags,
		"presets":       s.presetInfos(),
		"presetCatalog": s.presetCatalogMeta(),
		"bridges":       s.bridgeInfos(cfg),
	}, nil
}

// readToolsConfig 读取 tools.json；遇到旧版本（v2 / 旧形状）时把文件留档改名，
// 返回默认配置与诊断。绝不把旧配置解析成半成品——v3 不写迁移函数。
func (s *Service) readToolsConfig(path string) (toolconfig.Config, []string, error) {
	toolsWriteMu.Lock()
	defer toolsWriteMu.Unlock()
	return s.readToolsConfigLocked(path)
}

// 读旧版可能会重命名；同一份文件的其他写入不能落在版本判定和留档之间。
func (s *Service) readToolsConfigLocked(path string) (toolconfig.Config, []string, error) {
	cfg, err := toolconfig.Read(path)
	if err == nil {
		return cfg, nil, nil
	}
	if !errors.Is(err, toolconfig.ErrVersion) {
		return toolconfig.Config{}, nil, err
	}
	diags := s.archiveLegacyConfig(path)
	return toolconfig.Default(), diags, nil
}

// archiveLegacyConfig 把旧版 tools.json 改名为 tools.json.v2.bak 留档。
// 同名备份已存在时保留原文件不动（不覆盖用户可能更早的备份），只给诊断。
func (s *Service) archiveLegacyConfig(path string) []string {
	target := path + ".v2.bak"
	if _, err := os.Stat(target); err == nil {
		// 已有更早的备份：改用带时间戳的文件名，绝不留在原地——否则下一次 Patch
		// 会用新配置覆盖它，旧配置实际丢失（诊断曾承诺「原文件保留」）。
		target = fmt.Sprintf("%s.v2-%d.bak", path, time.Now().Unix())
	}
	if err := os.Rename(path, target); err != nil {
		msg := "旧版本 tools.json 留档失败（按默认配置启动，原文件保留）：" + err.Error()
		s.deps.Logf("warn", "外部工具配置：%s", msg)
		return []string{msg}
	}
	msg := "旧版本 tools.json 已留档为 " + filepath.Base(target) + "，本次按默认配置启动；请重新配置工具来源与能力后端"
	s.deps.Logf("info", "外部工具配置：%s", msg)
	return []string{msg}
}

// ===== 工具配置写入与校验 =====
// ToolsConfigPatchV2 应用增量补丁（双窗口安全：只覆盖本次改动的条目）。
//
// 文件不存在时从 Default() 起步：v3 没有迁移步骤，首次编辑直接建档是正常路径。
// 旧版本文件会先按 readToolsConfig 的口径留档改名，再基于默认配置打补丁。
func (s *Service) ToolsConfigPatchV2(patchJSON string) (map[string]interface{}, error) {
	root, err := s.root()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(root, "tools.json")
	toolsWriteMu.Lock()
	defer toolsWriteMu.Unlock()
	base, _, err := s.readToolsConfigLocked(path)
	if err != nil {
		return nil, err
	}
	patch, err := toolconfig.ParsePatch(patchJSON)
	if err != nil {
		return nil, err
	}
	next, err := toolconfig.ApplyPatch(base, patch)
	if err != nil {
		return nil, err
	}
	if err := toolconfig.Write(path, next); err != nil {
		return nil, err
	}
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{"config": cfg, "migrated": true}, nil
}

// ToolsConfigValidateV2 只校验不落盘（前端「保存」前预检）。
func (s *Service) ToolsConfigValidateV2(configJSON string) error {
	cfg, err := toolconfig.ParseConfig(configJSON)
	if err != nil {
		return err
	}
	return toolconfig.Validate(toolconfig.Normalize(cfg))
}

// ===== 能力来源令牌设置 / 清除 =====
// ToolsConfigSetSourceToken 给远程来源（http）设置 / 更换 Bearer 令牌。
//
// 与 SetProviderKey 同一条链路：明文经 dpapi 加密进 tool-keys.json，配置里只留
// `auth.tokenRef = dpapi:<id>`。sourceID 为空 / 来源不存在 / 非 http 都报错。
func (s *Service) ToolsConfigSetSourceToken(sourceID, token string) error {
	id := strings.TrimSpace(sourceID)
	if id == "" {
		return errors.New("未指定工具来源")
	}
	plain := strings.TrimSpace(token)
	if plain == "" {
		return errors.New("令牌不能为空")
	}
	if s.deps.Seal == nil {
		return errors.New("当前平台不支持加密存储，无法保存令牌")
	}
	sealed, err := s.deps.Seal(plain, "CaDt-DataLens 远程来源凭据："+id)
	if err != nil {
		return fmt.Errorf("令牌加密失败：%w", err)
	}
	if strings.TrimSpace(sealed) == "" || sealed == plain {
		return errors.New("当前平台不支持加密存储，已拒绝以明文落盘")
	}

	root, err := s.root()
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
	src, ok := cfg.Sources[id]
	if !ok {
		return fmt.Errorf("工具来源 %s 不存在", id)
	}
	if src.Transport != toolconfig.TransportHTTP {
		return fmt.Errorf("工具来源 %s 不是远程来源，无需令牌", id)
	}

	store, err := readKeyStore(s.keyStorePath())
	if err != nil {
		return err
	}
	refID := "source-" + id
	store[refID] = sealed
	if err := writeKeyStore(s.keyStorePath(), store); err != nil {
		return err
	}
	if src.Auth == nil {
		src.Auth = &toolconfig.Auth{Kind: toolconfig.AuthBearer}
	}
	if src.Auth.Kind == "" || src.Auth.Kind == toolconfig.AuthNone {
		src.Auth.Kind = toolconfig.AuthBearer
	}
	src.Auth.TokenRef = toolconfig.KeyRef(refID)
	cfg.Sources[id] = src
	return toolconfig.Write(path, cfg)
}

// ToolsConfigClearSourceToken 清空远程来源的 Bearer 令牌（auth 保留 kind，tokenRef 置空）。
func (s *Service) ToolsConfigClearSourceToken(sourceID string) error {
	id := strings.TrimSpace(sourceID)
	if id == "" {
		return errors.New("未指定工具来源")
	}
	root, err := s.root()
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
	src, ok := cfg.Sources[id]
	if !ok {
		return fmt.Errorf("工具来源 %s 不存在", id)
	}
	refID := "source-" + id
	store, err := readKeyStore(s.keyStorePath())
	if err != nil {
		return err
	}
	if _, has := store[refID]; has {
		delete(store, refID)
		if err := writeKeyStore(s.keyStorePath(), store); err != nil {
			return err
		}
	}
	if src.Auth != nil {
		src.Auth.TokenRef = ""
		cfg.Sources[id] = src
	}
	return toolconfig.Write(path, cfg)
}

// ===== OAuth 授权流程（开始 / 完成 / 刷新） =====
// ToolsConfigOAuthBegin 发起远程来源的 OAuth 2.1 授权（两段式第一段）：
// 发现授权服务器 → 起环回监听 → 动态注册 → 造 PKCE/state，返回授权 URL 与 flowID。
// 前端拿到 authURL 后用系统浏览器打开，再调 ToolsConfigOAuthFinish 等回调。
func (s *Service) ToolsConfigOAuthBegin(sourceID string) (map[string]interface{}, error) {
	id := strings.TrimSpace(sourceID)
	if id == "" {
		return nil, errors.New("未指定工具来源")
	}
	root, err := s.root()
	if err != nil {
		return nil, err
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		return nil, err
	}
	src, ok := cfg.Sources[id]
	if !ok {
		return nil, fmt.Errorf("工具来源 %s 不存在", id)
	}
	if src.Transport != toolconfig.TransportHTTP {
		return nil, fmt.Errorf("工具来源 %s 不是远程来源，无需 OAuth", id)
	}
	if strings.TrimSpace(src.URL) == "" {
		return nil, errors.New("远程来源缺少端点 URL")
	}
	flowID, err := randomID()
	if err != nil {
		return nil, err
	}
	// CIMD 优先：来源配置了元数据文档 URL 且授权服务器声明支持时免注册（DCR 回退）。
	authDeps := s.authDeps()
	if src.Auth != nil {
		authDeps.ClientMetadataURL = strings.TrimSpace(src.Auth.ClientMetadataURL)
	}
	authURL, flow, err := mcpauth.Begin(context.Background(), src.URL, "CaDt-DataLens", authDeps)
	if err != nil {
		return nil, err
	}
	s.oauthMu.Lock()
	// 同一个来源重复发起：关掉旧流程（旧监听）避免端口泄漏
	for fid, old := range s.oauthFlows {
		if fid != flowID {
			old.Close()
			delete(s.oauthFlows, fid)
		}
	}
	s.oauthFlows[flowID] = flow
	s.oauthMu.Unlock()
	return map[string]interface{}{"flowId": flowID, "authUrl": authURL}, nil
}

// ToolsConfigOAuthFinish 第二段：等环回回调（校验 state）→ 换令牌 → 加密落库 →
// 把来源的 auth 设为 oauth + tokenRef（资源令牌只对配置的 MCP 端点有效）。
func (s *Service) ToolsConfigOAuthFinish(sourceID, flowID string) (map[string]interface{}, error) {
	id := strings.TrimSpace(sourceID)
	fid := strings.TrimSpace(flowID)
	if id == "" || fid == "" {
		return nil, errors.New("缺少来源或流程标识")
	}
	s.oauthMu.Lock()
	flow, ok := s.oauthFlows[fid]
	delete(s.oauthFlows, fid)
	s.oauthMu.Unlock()
	if !ok {
		return nil, errors.New("授权流程不存在或已过期，请重新发起")
	}
	defer flow.Close()

	result, err := flow.Finish(context.Background())
	if err != nil {
		return nil, err
	}
	token := strings.TrimSpace(result.Token.AccessToken)
	if token == "" {
		return nil, errors.New("授权服务器未返回 access_token")
	}
	if s.deps.Seal == nil {
		return nil, errors.New("当前平台不支持加密存储，无法保存令牌")
	}
	sealed, err := s.deps.Seal(token, "CaDt-DataLens OAuth 令牌："+id)
	if err != nil {
		return nil, fmt.Errorf("令牌加密失败：%w", err)
	}
	if strings.TrimSpace(sealed) == "" || sealed == token {
		return nil, errors.New("当前平台不支持加密存储，已拒绝以明文落盘")
	}

	root, err := s.root()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(root, "tools.json")
	toolsWriteMu.Lock()
	defer toolsWriteMu.Unlock()
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return nil, err
	}
	src, ok := cfg.Sources[id]
	if !ok {
		return nil, fmt.Errorf("工具来源 %s 已被删除", id)
	}
	store, err := readKeyStore(s.keyStorePath())
	if err != nil {
		return nil, err
	}
	refID := "source-" + id
	store[refID] = sealed
	// refresh_token 同样加密落库（独立条目）：没有它，access_token 一过期就要
	// 重走完整授权（用户再点一次登录、再开一次浏览器）。
	hasRefresh := strings.TrimSpace(result.Token.RefreshToken) != ""
	if hasRefresh {
		sealedRefresh, err := s.deps.Seal(result.Token.RefreshToken, "CaDt-DataLens OAuth 刷新令牌："+id)
		if err != nil {
			return nil, fmt.Errorf("刷新令牌加密失败：%w", err)
		}
		if sealedRefresh == "" || sealedRefresh == result.Token.RefreshToken {
			return nil, errors.New("当前平台不支持加密存储，已拒绝以明文落盘 refresh_token")
		}
		store[refID+"-refresh"] = sealedRefresh
	} else {
		delete(store, refID+"-refresh") // 服务器没发刷新令牌：清掉旧的，防止拿失效凭据瞎刷
	}
	if err := writeKeyStore(s.keyStorePath(), store); err != nil {
		return nil, err
	}
	// client_id（CIMD 的 URL / DCR 的 id）与到期时间是刷新的必要输入，非机密、明文进配置；
	// 用户配置的 CIMD 元数据文档 URL 原样保留（下次刷新 / 重授权还要用）。
	prevAuth := src.Auth
	src.Auth = &toolconfig.Auth{
		Kind:      toolconfig.AuthOAuth,
		TokenRef:  toolconfig.KeyRef(refID),
		ClientID:  strings.TrimSpace(result.Client.ClientID),
		ExpiresAt: result.Token.ExpiresAt,
	}
	if prevAuth != nil {
		src.Auth.ClientMetadataURL = prevAuth.ClientMetadataURL
	}
	cfg.Sources[id] = src
	if err := toolconfig.Write(path, cfg); err != nil {
		return nil, err
	}
	// 附带给前端的到期与身份信息（不落明文日志）。
	return map[string]interface{}{
		"sourceId":   id,
		"expiresAt":  result.Token.ExpiresAt,
		"scope":      result.Token.Scope,
		"hasRefresh": hasRefresh,
		"clientId":   src.Auth.ClientID,
		"authMode":   cimdOrDCR(src.Auth.ClientID),
	}, nil
}

// cimdOrDCR 诊断用：client_id 是 URL 即 CIMD，否则 DCR。
func cimdOrDCR(clientID string) string {
	l := strings.ToLower(clientID)
	if strings.HasPrefix(l, "https://") || strings.HasPrefix(l, "http://") {
		return "cimd"
	}
	return "dcr"
}

// ToolsConfigOAuthRefresh 用已存的 refresh_token 换新 access_token（用户无感）。
// 服务器没发过 refresh_token、或刷新被拒（invalid_grant——常见于令牌已被吊销）时
// 返回错误，前端据此提示重新登录。
func (s *Service) ToolsConfigOAuthRefresh(sourceID string) (map[string]interface{}, error) {
	id := strings.TrimSpace(sourceID)
	if id == "" {
		return nil, errors.New("未指定工具来源")
	}
	tok, err := s.refreshSourceToken(context.Background(), id)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{
		"sourceId":  id,
		"expiresAt": tok.ExpiresAt,
		"scope":     tok.Scope,
	}, nil
}

// ===== 令牌刷新与 CIMD / DCR 回退 =====
// refreshSourceToken 刷新某个远程来源的 access_token 并落库。Begin/Finish 之外的
// 第三条 OAuth 链路：不碰浏览器、不碰环回，只要 refresh_token 还有效就静默续期。
func (s *Service) refreshSourceToken(ctx context.Context, id string) (mcpauth.Token, error) {
	root, err := s.root()
	if err != nil {
		return mcpauth.Token{}, err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return mcpauth.Token{}, err
	}
	src, ok := cfg.Sources[id]
	if !ok {
		return mcpauth.Token{}, fmt.Errorf("工具来源 %s 不存在", id)
	}
	if src.Auth == nil || src.Auth.Kind != toolconfig.AuthOAuth {
		return mcpauth.Token{}, fmt.Errorf("工具来源 %s 未走 OAuth 授权", id)
	}
	clientID := strings.TrimSpace(src.Auth.ClientID)
	if clientID == "" {
		return mcpauth.Token{}, errors.New("缺少 client_id，无法刷新（请重新授权）")
	}
	store, err := readKeyStore(s.keyStorePath())
	if err != nil {
		return mcpauth.Token{}, err
	}
	sealedRefresh, ok := store["source-"+id+"-refresh"]
	if !ok || strings.TrimSpace(sealedRefresh) == "" {
		return mcpauth.Token{}, errors.New("没有已保存的 refresh_token，请重新授权")
	}
	if s.deps.Unseal == nil {
		return mcpauth.Token{}, errors.New("当前平台不支持解密，无法读取刷新令牌")
	}
	refreshToken, err := s.deps.Unseal(sealedRefresh, "CaDt-DataLens OAuth 刷新令牌："+id)
	if err != nil {
		return mcpauth.Token{}, fmt.Errorf("刷新令牌解密失败：%w", err)
	}
	meta, err := mcpauth.Discover(ctx, src.URL, s.authDeps())
	if err != nil {
		return mcpauth.Token{}, err
	}
	tok, err := mcpauth.Refresh(ctx, meta, clientID, refreshToken, src.URL, s.authDeps())
	if err != nil {
		return mcpauth.Token{}, err
	}
	if s.deps.Seal == nil {
		return mcpauth.Token{}, errors.New("当前平台不支持加密存储，无法保存新令牌")
	}
	sealed, err := s.deps.Seal(tok.AccessToken, "CaDt-DataLens OAuth 令牌："+id)
	if err != nil {
		return mcpauth.Token{}, fmt.Errorf("令牌加密失败：%w", err)
	}
	if sealed == "" || sealed == tok.AccessToken {
		return mcpauth.Token{}, errors.New("当前平台不支持加密存储，已拒绝以明文落盘")
	}
	var rotated string
	if strings.TrimSpace(tok.RefreshToken) != "" {
		encrypted, err := s.deps.Seal(tok.RefreshToken, "CaDt-DataLens OAuth 刷新令牌："+id)
		if err == nil && encrypted != "" && encrypted != tok.RefreshToken {
			rotated = encrypted
		}
	}
	// 相同来源在请求期间已被删除、换绑或重新授权时，不能写回旧结果。
	toolsWriteMu.Lock()
	defer toolsWriteMu.Unlock()
	latest, err := toolconfig.Read(path)
	if err != nil {
		return mcpauth.Token{}, err
	}
	current, ok := latest.Sources[id]
	if !ok || current.URL != src.URL || current.Transport != src.Transport || !reflect.DeepEqual(current.Auth, src.Auth) {
		return mcpauth.Token{}, errors.New("工具来源已变更，请重新刷新")
	}
	latestStore, err := readKeyStore(s.keyStorePath())
	if err != nil {
		return mcpauth.Token{}, err
	}
	ref := "source-" + id
	if latestStore[ref+"-refresh"] != sealedRefresh || latestStore[ref] != store[ref] {
		return mcpauth.Token{}, errors.New("工具来源凭据已变更，请重新刷新")
	}
	cfg, src, store = latest, current, latestStore
	store[ref] = sealed
	if rotated != "" {
		store[ref+"-refresh"] = rotated
	}
	if err := writeKeyStore(s.keyStorePath(), store); err != nil {
		return mcpauth.Token{}, err
	}
	// 到期时间进配置（ResolveToken 的自动刷新按它判断）。
	src.Auth.ExpiresAt = tok.ExpiresAt
	cfg.Sources[id] = src
	if err := toolconfig.Write(path, cfg); err != nil {
		return mcpauth.Token{}, err
	}
	return tok, nil
}

// ===== HTTP 工具桥开关 =====
// BridgeEnabled 读 tools.json 的跨 harness 信箱开关（v3 真源，字段 bridgeMailboxEnabled）。
func (s *Service) BridgeEnabled() (bool, error) {
	root, err := s.root()
	if err != nil {
		return false, err
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		return false, err
	}
	return cfg.BridgeMailboxEnabled, nil
}

// toolsWriteMu 保护所有进程内 tools.json 写入者（含 MCP、桥接、旧版留档等）的完整读改写。
// 文件替换本身已原子化，但锁若只保护 Write，旧快照仍可能覆盖其他窗口刚改的字段。
// OAuth 网络阶段不得持锁；提交前重新读取并校验相关来源，保留其他配置的最新内容。
var toolsWriteMu sync.Mutex

// BridgeSetEnabled 写 tools.json 的跨 harness 信箱开关。
func (s *Service) BridgeSetEnabled(enabled bool) error {
	toolsWriteMu.Lock()
	defer toolsWriteMu.Unlock()
	root, err := s.root()
	if err != nil {
		return err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return err
	}
	cfg.BridgeMailboxEnabled = enabled
	return toolconfig.Write(path, cfg)
}

// ===== 密钥库与随机 id =====
// authDeps 组装 mcpauth 的依赖：HTTP 客户端（不跟随跨站重定向由 mcpauth 负责端点校验）、日志。
func (s *Service) authDeps() mcpauth.Deps {
	return mcpauth.Deps{
		Logf: func(level, format string, args ...any) { s.deps.Logf(level, format, args...) },
		// OpenURL 不在此注入：两段式下浏览器由前端打开，Begin 只产 URL。
	}
}

// randomID 生成不透明 id（flowID）。用 crypto/rand，避免可预测。
func randomID() (string, error) {
	buf := make([]byte, 16)
	if _, err := crand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// keyStorePath 凭据文件的绝对路径。
func (s *Service) keyStorePath() string {
	root, err := s.root()
	if err != nil {
		return ""
	}
	return filepath.Join(root, "tool-keys.json")
}

func (s *Service) hasKeyStore() bool {
	path := s.keyStorePath()
	if path == "" {
		return false
	}
	_, err := os.Stat(path)
	return err == nil
}
