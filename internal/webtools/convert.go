// convert.go：v1 external-tools.json → toolconfig v2 迁移输入的适配。
//
// 只做形状转换，不做归一化/校验（在 internal/toolconfig）。明文 APIKey 原样带出，
// 由根壳加密成 dpapi 引用后再写回 v2 配置——本包不碰凭据存储。
package webtools

import "datalens/internal/toolconfig"

// ToLegacyExternal 把 v1 外部工具配置转成迁移输入。
func ToLegacyExternal(cfg Config) toolconfig.LegacyExternal {
	raw := NormalizeConfig(cfg)
	out := toolconfig.LegacyExternal{
		Enabled:       cfg.Enabled,
		BaseURL:       cfg.BaseURL,
		APIKey:        cfg.APIKey,
		SearchCount:   raw.SearchCount,
		BridgeMailbox: raw.BridgeMailboxEnabled,
		Capabilities:  make(map[string]toolconfig.LegacyCapability, len(raw.Capabilities)),
		MCPBindings:   make(map[string]string, len(raw.MCPBindings)),
	}
	for _, p := range raw.Providers {
		out.Providers = append(out.Providers, toolconfig.LegacyProvider{
			ID:      p.ID,
			Name:    p.Name,
			Enabled: p.Enabled,
			BaseURL: p.BaseURL,
			APIKey:  p.APIKey,
		})
	}
	for key, item := range raw.Capabilities {
		out.Capabilities[key] = toolconfig.LegacyCapability{Mode: item.Mode, ProviderID: item.ProviderID}
	}
	for key, binding := range raw.MCPBindings {
		out.MCPBindings[key] = binding
	}
	return out
}
