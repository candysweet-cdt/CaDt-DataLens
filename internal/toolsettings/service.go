// service.go：外部工具配置 v2 的服务层——文件位置、一次性迁移、读写与补丁。
//
// 分层位置：toolconfig（L0 纯数据）之上、组合根之下的 L2 绑定层。它负责三件只有
// 「知道全局环境」才能做的事：
//
//	1. 定位文件（应用数据目录 / tools.json、/tool-keys.json）
//	2. 把 v1 两份文件（mcp.json + external-tools.json）迁移成 v2（一次性、幂等）
//	3. 把明文 Key 交给 dpapi 加密后存进独立的凭据文件（配置里只留 dpapi:<id> 引用）
//
// 为什么放在独立包而不是根：迁移要同时 import mcp 与 webtools，而这两个包已经
// import toolconfig（convert.go）——放进 toolconfig 会形成循环依赖。
package toolsettings

import (
	"context"
	crand "crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"datalens/internal/mcp"
	"datalens/internal/mcpauth"
	"datalens/internal/toolconfig"
	"datalens/internal/webtools"
)

// Deps 服务依赖（全部由根壳注入；必需项在 New 里 fail-fast）。
type Deps struct {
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

// ToolsConfigGetV2 读取 v2 配置（文件不存在时返回默认配置，不写盘）。
// migrated=false 表示 tools.json 尚未生成，前端应提示「可运行一次迁移」。
func (s *Service) ToolsConfigGetV2() (map[string]interface{}, error) {
	root, err := s.root()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(root, "tools.json")
	_, statErr := os.Stat(path)
	exists := statErr == nil

	cfg, err := toolconfig.Read(path)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{
		"config":   cfg,
		"migrated": exists,
		"keyStore": s.hasKeyStore(),
	}, nil
}

// ToolsConfigMigrate 把 v1 两份文件迁移成 tools.json（一次性、幂等）。
//
// 幂等：tools.json 已存在时直接返回现状（migrated=false），不重新合并——否则
// P1 切换前的任何 v1 改动都会把 v2 里已有的编辑冲掉。
//
// 刻意不改名 v1 文件：P0 阶段运行态仍读 mcp.json / external-tools.json，
// 改名会让现有功能立刻失效。改名与清理留到运行态切到 v2 之后。
func (s *Service) ToolsConfigMigrate() (map[string]interface{}, error) {
	root, err := s.root()
	if err != nil {
		return nil, err
	}
	toolsPath := filepath.Join(root, "tools.json")
	if _, statErr := os.Stat(toolsPath); statErr == nil {
		cfg, readErr := toolconfig.Read(toolsPath)
		if readErr != nil {
			return nil, readErr
		}
		// 两步迁移的第二步：老版本迁移过但还没改名（.v1.bak 是后补的），这里补上。
		diags := s.renameLegacyV1Files(root)
		return map[string]interface{}{
			"config":   cfg,
			"migrated": false,
			"diags":    append([]string{"tools.json 已存在，未重复迁移"}, diags...),
		}, nil
	}

	diags := make([]string, 0, 8)

	// v1 来源：mcp.json。损坏时记录诊断、按空配置继续（迁移不能因为一份坏文件整体失败）。
	var mcpCfg mcp.MCPConfig
	if cfg, readErr := mcp.ReadConfigAt(root); readErr != nil {
		diags = append(diags, "读取 mcp.json 失败，MCP 来源未迁移："+readErr.Error())
		s.deps.Logf("warn", "外部工具迁移：读取 mcp.json 失败：%v", readErr)
	} else {
		mcpCfg = cfg
	}

	// v1 内置提供方：external-tools.json。同样容忍损坏。
	var extCfg webtools.Config
	extPath := filepath.Join(root, "external-tools.json")
	if cfg, loadErr := webtools.LoadConfig(extPath); loadErr != nil {
		if !errors.Is(loadErr, webtools.ErrConfigCorrupt) {
			diags = append(diags, "读取 external-tools.json 失败，内置提供方未迁移："+loadErr.Error())
		} else {
			diags = append(diags, "external-tools.json 已损坏，内置提供方未迁移（原文件保留）")
		}
		s.deps.Logf("warn", "外部工具迁移：读取 external-tools.json 失败：%v", loadErr)
	} else {
		extCfg = cfg
	}

	result := toolconfig.MigrateLegacy(
		mcp.ConfigEnabled(mcpCfg),
		mcp.ToLegacyServers(mcpCfg),
		webtools.ToLegacyExternal(extCfg),
		mcp.LegacyTools(mcpCfg),
	)
	diags = append(diags, result.Diags...)

	// 明文 Key → dpapi 密文凭据文件；失败则清掉占位引用并提示重填（绝不退回明文）。
	if len(result.KeyMigrations) > 0 {
		store, keyDiags := s.sealKeys(result.KeyMigrations)
		diags = append(diags, keyDiags...)
		for id, provider := range result.Config.BuiltinProviders {
			if provider.KeyRef == "" {
				continue
			}
			refID := strings.TrimPrefix(provider.KeyRef, "dpapi:")
			if _, ok := store[refID]; !ok {
				provider.KeyRef = ""
				result.Config.BuiltinProviders[id] = provider
			}
		}
	}

	if err := toolconfig.Write(toolsPath, result.Config); err != nil {
		return nil, err
	}
	// 两步迁移的第二步：v1 快照改名（迁移先成功落盘，再改名——两步分开，
	// 改名失败不回滚迁移，只留诊断）。此后 v1 只读。
	diags = append(diags, s.renameLegacyV1Files(root)...)
	cfg, err := toolconfig.Read(toolsPath)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{
		"config":   cfg,
		"migrated": true,
		"diags":    diags,
		"keyStore": s.hasKeyStore(),
	}, nil
}

// renameLegacyV1Files 把 v1 配置改名为 .v1.bak 快照（不删除——回滚时改回原名即可）。
// 运行态只读 tools.json，改名是收尾清理；任何失败只记诊断，不阻塞迁移。
// 幂等：v1 文件不存在（已改名）直接跳过；目标 .v1.bak 已存在时保留原文件不覆盖。
func (s *Service) renameLegacyV1Files(root string) []string {
	diags := []string{}
	for _, name := range []string{"mcp.json", "external-tools.json"} {
		src := filepath.Join(root, name)
		if _, err := os.Stat(src); err != nil {
			continue // 已改名或从未存在
		}
		dst := src + ".v1.bak"
		if _, err := os.Stat(dst); err == nil {
			diags = append(diags, name+" 的备份 "+name+".v1.bak 已存在，原文件保留未改名")
			continue
		}
		if err := os.Rename(src, dst); err != nil {
			diags = append(diags, "v1 快照改名失败（不影响使用）："+name+"："+err.Error())
			s.deps.Logf("warn", "外部工具迁移：v1 快照改名失败 %s：%v", name, err)
			continue
		}
		diags = append(diags, "v1 快照已改名："+name+" → "+name+".v1.bak")
	}
	return diags
}

// ToolsConfigPatchV2 应用增量补丁（双窗口安全：只覆盖本次改动的条目）。
//
// 文件必须已存在：缺文件时拒绝而不是静默建档——否则 Patch 会先写出一份空的 v2，
// 之后 ToolsConfigMigrate 因「已存在」早退，v1 配置被永久孤立（评审 P0.1-4）。
func (s *Service) ToolsConfigPatchV2(patchJSON string) (map[string]interface{}, error) {
	root, err := s.root()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(root, "tools.json")
	if _, statErr := os.Stat(path); statErr != nil {
		if os.IsNotExist(statErr) {
			return nil, errors.New("外部工具配置尚未初始化，请先运行一次迁移")
		}
		return nil, statErr
	}
	base, err := toolconfig.Read(path)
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

// keyRefID 内置提供方凭据的引用 id：与迁移期的 sealKeys / BuiltinProvider 读取同一口径
// （internal/toolsettings/runtime.go 按 dpapi:<id> 反查 tool-keys.json）。
func keyRefID(providerID string) string { return "builtin-" + providerID }

// ToolsConfigSetProviderKey 给某个内置提供方（DeepSeek 账号）设置 / 更换 API Key。
//
// 为什么单独一个绑定而不是塞进 ToolsConfigPatchV2：v2 配置里只允许存 dpapi:<id> 引用，
// 明文 Key 必须经 dpapi 加密另存 tool-keys.json（与迁移期 sealKeys 同一条路）。Patch
// 只搬运已有引用，不产生密文——若允许明文进 Patch，就等于允许明文进工具的配置文件。
//
// 失败语义（与迁移期一致，绝不退回明文）：
//   - 平台不支持加密（Seal 为 nil / 加密结果等于明文）：拒绝，配置与凭据文件都不动；
//   - providerID 不存在：报错（前端应在打开编辑器前就取到 id）；
//   - 凭据文件写入失败：不更新配置里的 KeyRef，避免出现「引用了但没有密文」的悬空。
func (s *Service) ToolsConfigSetProviderKey(providerID, apiKey string) error {
	id := strings.TrimSpace(providerID)
	if id == "" {
		return errors.New("未指定内置提供方")
	}
	plain := strings.TrimSpace(apiKey)
	if plain == "" {
		return errors.New("API Key 不能为空")
	}
	if s.deps.Seal == nil {
		return errors.New("当前平台不支持加密存储，无法保存 API Key")
	}
	sealed, err := s.deps.Seal(plain, "CaDt-DataLens 外部工具凭据："+id)
	if err != nil {
		return fmt.Errorf("API Key 加密失败：%w", err)
	}
	// 非 Windows 的 dpapi.Protect 是明文透传：密文等于明文 = 没加密，拒绝写入（评审 P0.1-3 同口径）。
	if strings.TrimSpace(sealed) == "" || sealed == plain {
		return errors.New("当前平台不支持加密存储，已拒绝以明文落盘")
	}

	root, err := s.root()
	if err != nil {
		return err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return err
	}
	provider, ok := cfg.BuiltinProviders[id]
	if !ok {
		return fmt.Errorf("内置提供方 %s 不存在", id)
	}

	store, err := readKeyStore(s.keyStorePath())
	if err != nil {
		return err
	}
	refID := keyRefID(id)
	store[refID] = sealed
	if err := writeKeyStore(s.keyStorePath(), store); err != nil {
		return err
	}
	provider.KeyRef = toolconfig.KeyRef(refID)
	cfg.BuiltinProviders[id] = provider
	return toolconfig.Write(path, cfg)
}

// ToolsConfigClearProviderKey 清空某个内置提供方的 API Key（其余配置保留）。
//
// 先清凭据文件再清配置里的引用：顺序反了会短暂留下「配置引用了、密文已删」的悬空，
// 执行侧读到会报「密文丢失」而不是「未填写 Key」，误导用户。密文文件里没有该条目
// 不算错误（可能已被清理），照常把引用清空。
func (s *Service) ToolsConfigClearProviderKey(providerID string) error {
	id := strings.TrimSpace(providerID)
	if id == "" {
		return errors.New("未指定内置提供方")
	}
	root, err := s.root()
	if err != nil {
		return err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return err
	}
	provider, ok := cfg.BuiltinProviders[id]
	if !ok {
		return fmt.Errorf("内置提供方 %s 不存在", id)
	}

	refID := keyRefID(id)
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
	provider.KeyRef = ""
	cfg.BuiltinProviders[id] = provider
	return toolconfig.Write(path, cfg)
}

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
	store["source-"+id] = sealed
	if strings.TrimSpace(tok.RefreshToken) != "" {
		sealedRefresh, err := s.deps.Seal(tok.RefreshToken, "CaDt-DataLens OAuth 刷新令牌："+id)
		if err == nil && sealedRefresh != "" && sealedRefresh != tok.RefreshToken {
			store["source-"+id+"-refresh"] = sealedRefresh
		}
	}
	if err := writeKeyStore(s.keyStorePath(), store); err != nil {
		return mcpauth.Token{}, err
	}
	// 到期时间进配置（ResolveToken 的自动刷新按它判断）。
	if src.Auth == nil {
		src.Auth = &toolconfig.Auth{Kind: toolconfig.AuthOAuth}
	}
	src.Auth.ExpiresAt = tok.ExpiresAt
	cfg.Sources[id] = src
	if err := toolconfig.Write(path, cfg); err != nil {
		return mcpauth.Token{}, err
	}
	return tok, nil
}

// BridgeEnabled 读 tools.json 的跨 harness 信箱开关（v2 真源；v1 的 external-tools.json
// 已随迁移改名快照，桥接开关随之迁到 tools.json 的 bridgeMailboxEnabled 字段）。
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

// bridgeToggleMu 开关的读-改-写互斥（进程内）：避免两个窗口同时翻转时互相覆盖。
// toolconfig.Write 本身是原子落盘，这里再加一层串行化防「后写覆盖先写」。
var bridgeToggleMu sync.Mutex

// BridgeSetEnabled 写 tools.json 的跨 harness 信箱开关。
func (s *Service) BridgeSetEnabled(enabled bool) error {
	bridgeToggleMu.Lock()
	defer bridgeToggleMu.Unlock()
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

// sealKeys 把明文 Key 加密写进凭据文件，返回「引用 id → 密文」与诊断。
// 任一条加密失败只影响它自己：不清空其他条目，也不退回明文。
func (s *Service) sealKeys(migrations []toolconfig.KeyMigration) (map[string]string, []string) {
	store, diags := map[string]string{}, []string{}
	if s.deps.Seal == nil {
		return store, []string{"当前平台不支持加密存储，已配置的 Key 未迁移，请在外部工具页重新填写"}
	}
	for _, item := range migrations {
		refID := "builtin-" + item.ProviderID
		sealed, err := s.deps.Seal(item.PlainKey, "CaDt-DataLens 外部工具凭据："+item.ProviderID)
		if err != nil {
			diags = append(diags, fmt.Sprintf("「%s」的 Key 加密失败，请重新填写：%v", item.ProviderID, err))
			s.deps.Logf("warn", "外部工具迁移：Key 加密失败（%s）：%v", item.ProviderID, err)
			continue
		}
		// 非 Windows 的 dpapi.Protect 是明文透传（dpapi_other.go），这里必须识破：
		// 密文与明文相同 = 没加密，按「未迁移」处理，绝不把明文写进凭据文件（评审 P0.1-3）。
		if strings.TrimSpace(sealed) == "" || sealed == item.PlainKey {
			diags = append(diags, fmt.Sprintf("「%s」的 Key 未能加密（当前平台不支持加密存储），已拒绝以明文落盘，请重新填写", item.ProviderID))
			s.deps.Logf("warn", "外部工具迁移：Key 未被加密（%s），拒绝写入凭据文件", item.ProviderID)
			continue
		}
		store[refID] = sealed
	}
	if len(store) > 0 {
		if err := writeKeyStore(s.keyStorePath(), store); err != nil {
			s.deps.Logf("warn", "外部工具迁移：凭据文件写入失败：%v", err)
			return map[string]string{}, append(diags, "凭据文件写入失败，已配置的 Key 未迁移")
		}
	}
	return store, diags
}
