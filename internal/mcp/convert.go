// convert.go：v1 mcp.json → toolconfig v2 迁移输入的适配（唯一一处知道两种形状的映射）。
//
// 只做「形状转换」，不做归一化与校验：那些在 internal/toolconfig 里（纯函数、单测覆盖）。
// 本文件存在的理由是把「mcp 包知道 MCPServerConfig、toolconfig 包不知道」这条边界放在一处，
// 避免 toolconfig 反向依赖 mcp，也避免根壳里散落字段搬运。
package mcp

import "datalens/internal/toolconfig"

// ToLegacyServers 把 v1 mcp.json 的全部 server 转成迁移输入。
func ToLegacyServers(cfg MCPConfig) map[string]toolconfig.LegacyServer {
	out := make(map[string]toolconfig.LegacyServer, len(cfg.MCPServers))
	for name, s := range cfg.MCPServers {
		out[name] = toolconfig.LegacyServer{
			Command:          s.Command,
			Args:             append([]string(nil), s.Args...),
			Env:              copyEnv(s.Env),
			Cwd:              s.Cwd,
			Enabled:          s.Enabled,
			StartupTimeoutMs: s.StartupTimeoutMs,
			CallTimeoutMs:    s.CallTimeoutMs,
			CloseTimeoutMs:   s.CloseTimeoutMs,
			EnabledTools:     append([]string(nil), s.EnabledTools...),
			Notes:            s.Notes,
		}
	}
	return out
}

// LegacyTools 列出「可用于反查绑定」的工具三元组。
//
// v1 的 mcpBindings 存公开名，而公开名在有损路径上带 hash、绝不能反解
// （mcp_name.go）。迁移发生在启动早期，此时 server 进程没起、拿不到 tools/list——
// 但 v1 规定「工具必须勾选才可见」，所以「已勾选工具」就是绑定可能取值的全集。
// 未勾选的工具本来就不该被绑定（绑定失效时 effectiveExternalMode 也按 off 处理）。
func LegacyTools(cfg MCPConfig) []toolconfig.LegacyTool {
	var out []toolconfig.LegacyTool
	for name, s := range cfg.MCPServers {
		for _, raw := range s.EnabledTools {
			out = append(out, toolconfig.LegacyTool{
				Server: name,
				Raw:    raw,
				Public: mcpPublicToolName(name, raw),
			})
		}
	}
	return out
}

// ConfigEnabled 返回 v1 总开关的布尔值（缺省 = 启用）。
func ConfigEnabled(cfg MCPConfig) bool {
	return mcpConfigEnabled(cfg)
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
