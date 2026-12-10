// migrate.go：v1（mcp.json + external-tools.json）→ v2（tools.json）的纯函数迁移。
//
// 纯函数是硬要求：同一份旧配置迁移多次必须得到同一结果（幂等），且不依赖 dpapi、
// 文件系统或运行态。明文 Key 不在本包里加密——它以 KeyMigration 的形式交回调用方
// （根壳），由根壳用 dpapi 落库后把 KeyRef 填进配置；本包只保证「配置里永远不出现明文」。
package toolconfig

import (
	"fmt"
	"sort"
	"strings"
)

// v1 的能力来源模式里有两个 v2 不存在的值（provider / mcp），迁移时按名字识别。
const (
	legacyModeProvider = "provider"
	legacyModeMCP      = "mcp"
)

// LegacyServer 是 v1 mcp.json 里一条 server 的迁移快照（字段与 internal/mcp.MCPServerConfig 对应）。
type LegacyServer struct {
	Command          string
	Args             []string
	Env              map[string]string
	Cwd              string
	Enabled          *bool
	StartupTimeoutMs int
	CallTimeoutMs    int
	CloseTimeoutMs   int
	EnabledTools     []string
	Notes            string
}

// LegacyProvider 是 v1 external-tools.json 里一家服务提供商的迁移快照。
type LegacyProvider struct {
	ID      string
	Name    string
	Enabled bool
	BaseURL string
	// APIKey 是明文（v1 存的就是明文）。迁移后必须由调用方加密成 dpapi 引用。
	APIKey string
}

// LegacyCapability v1 的能力来源（mode=builtin|provider|mcp|off + providerId）。
type LegacyCapability struct {
	Mode       string
	ProviderID string
}

// LegacyTool 一个已知的 MCP 工具三元组（server 名 / 原始名 / 公开名）。
//
// 迁移只能靠它把 v1 的 mcpBindings（存的是公开名）还原成 (sourceId, tool)：
// 公开名在有损路径上会加 hash 且「绝不被字符串反解」（internal/mcp/mcp_name.go），
// 所以这里必须拿现成的映射表反查，不能拆字符串。
type LegacyTool struct {
	Server string
	Raw    string
	Public string
}

// LegacyExternal 是 v1 external-tools.json 的迁移快照。
type LegacyExternal struct {
	Enabled      bool
	BaseURL      string
	APIKey       string
	Providers    []LegacyProvider
	Capabilities map[string]LegacyCapability
	MCPBindings  map[string]string
	SearchCount  int
	BridgeMailbox bool
}

// KeyMigration 一条需要加密落库的明文 Key。ProviderID 对应 BuiltinProviders 里的条目。
type KeyMigration struct {
	ProviderID string
	PlainKey   string
}

// MigrationResult 迁移结果：配置 + 待加密 Key + 人类可读的诊断（写日志 / 展示给用户）。
type MigrationResult struct {
	Config        Config
	KeyMigrations []KeyMigration
	Diags         []string
}

// MigrateLegacy 把 v1 两文件合成 v2 配置（纯函数、幂等）。
func MigrateLegacy(mcpEnabled bool, servers map[string]LegacyServer, ext LegacyExternal, tools []LegacyTool) MigrationResult {
	cfg := Default()
	cfg.Enabled = boolPtr(mcpEnabled)
	cfg.SearchCount = ext.SearchCount
	cfg.BridgeMailboxEnabled = ext.BridgeMailbox
	diags := make([]string, 0, 4)

	// ---- 来源：v1 的 mcpServers 全部是 stdio ----
	names := make([]string, 0, len(servers))
	for name := range servers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		legacy := servers[name]
		src := Source{
			Transport:        TransportStdio,
			Command:          legacy.Command,
			Args:             legacy.Args,
			Env:              legacy.Env,
			Cwd:              legacy.Cwd,
			Enabled:          legacy.Enabled,
			StartupTimeoutMs: legacy.StartupTimeoutMs,
			CallTimeoutMs:    legacy.CallTimeoutMs,
			CloseTimeoutMs:   legacy.CloseTimeoutMs,
			EnabledTools:     legacy.EnabledTools,
			Notes:            legacy.Notes,
		}
		if _, ok := normalizeSource(src); !ok {
			diags = append(diags, fmt.Sprintf("来源 %s 缺少启动命令，已跳过", name))
			continue
		}
		cfg.Sources[name] = src
	}

	// ---- 内置提供方：v1 providers[] 或旧单份配置 ----
	providers := ext.Providers
	if len(providers) == 0 && (ext.Enabled || strings.TrimSpace(ext.BaseURL) != "" || strings.TrimSpace(ext.APIKey) != "") {
		providers = []LegacyProvider{{
			ID: "legacy", Name: "DeepSeek 默认",
			Enabled: ext.Enabled, BaseURL: ext.BaseURL, APIKey: ext.APIKey,
		}}
	}
	for _, p := range providers {
		id := strings.TrimSpace(p.ID)
		if id == "" {
			diags = append(diags, fmt.Sprintf("服务提供商 %q 缺少 id，已跳过", p.Name))
			continue
		}
		item := BuiltinProvider{ID: id, Name: p.Name, Enabled: p.Enabled, BaseURL: p.BaseURL}
		if key := strings.TrimSpace(p.APIKey); key != "" {
			// 占位引用：根壳用 dpapi 加密成功后原样使用；加密失败则由调用方清空并提示重新填写。
			item.KeyRef = KeyRef("builtin-" + id)
		}
		cfg.BuiltinProviders[id] = item
	}
	result := MigrationResult{Config: cfg, Diags: diags}
	for _, p := range providers {
		if key := strings.TrimSpace(p.APIKey); key != "" && strings.TrimSpace(p.ID) != "" {
			result.KeyMigrations = append(result.KeyMigrations, KeyMigration{ProviderID: strings.TrimSpace(p.ID), PlainKey: key})
		}
	}

	// ---- 能力绑定 ----
	for _, key := range CapabilityKeys {
		raw, ok := ext.Capabilities[key]
		if !ok {
			continue
		}
		mode := strings.ToLower(strings.TrimSpace(raw.Mode))
		switch mode {
		case ModeBuiltin:
			if key == "search" {
				result.Config.Capabilities[key] = CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinBing}
			} else if key == "fetch" {
				result.Config.Capabilities[key] = CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinFetcher}
			}
		case legacyModeProvider:
			pid := strings.TrimSpace(raw.ProviderID)
			if pid == "" {
				pid = "legacy"
			}
			if _, ok := result.Config.BuiltinProviders[pid]; !ok {
				// 显式写 off：不写会保留 Default() 的 search=Bing / fetch=自写抓取，
				// 与「按关闭处理」的诊断自相矛盾（评审 P0.1-2）。
				result.Config.Capabilities[key] = CapabilityBinding{Mode: ModeOff}
				result.Diags = append(result.Diags, fmt.Sprintf("「%s」绑定的服务提供商 %s 已不存在，按关闭处理", CapabilityLabels[key], pid))
				continue
			}
			result.Config.Capabilities[key] = CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinDeepSeek, ProviderID: pid}
		case ModeSource, legacyModeMCP:
			public := strings.TrimSpace(ext.MCPBindings[key])
			if public == "" {
				result.Config.Capabilities[key] = CapabilityBinding{Mode: ModeOff}
				result.Diags = append(result.Diags, fmt.Sprintf("「%s」选了本地 MCP 但未绑定工具，按关闭处理", CapabilityLabels[key]))
				continue
			}
			src, rawName, ok := resolveLegacyTool(public, tools)
			if !ok {
				result.Config.Capabilities[key] = CapabilityBinding{Mode: ModeOff}
				result.Diags = append(result.Diags, fmt.Sprintf("「%s」绑定的 MCP 工具 %s 已不可用（服务器停用或工具未勾选），按关闭处理", CapabilityLabels[key], public))
				continue
			}
			result.Config.Capabilities[key] = CapabilityBinding{Mode: ModeSource, SourceID: src, Tool: rawName}
		}
	}
	return result
}

// resolveLegacyTool 用现成三元组反查公开名对应的 (sourceId, rawTool)。
func resolveLegacyTool(public string, tools []LegacyTool) (string, string, bool) {
	for _, t := range tools {
		if t.Public == public {
			return t.Server, t.Raw, true
		}
	}
	return "", "", false
}
