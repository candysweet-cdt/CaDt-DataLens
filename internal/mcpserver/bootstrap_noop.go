//go:build !mcp

package mcpserver

// bootstrap_noop.go：标准构建（无 -tags mcp）——完全不包含 v3 内置 MCP server，
// 无网络端点，引导是空操作。需要「外部 agent 驱动应用」能力时用
// tools/rebuild-exe.ps1 -IncludeMCP 出变体包，见 bootstrap_mcp.go 与
// docs/finished-plans/app-mcp-server.md。

// Bootstrap 在标准构建下不做任何事（保留签名，供根 main 无条件调用）。
func Bootstrap(_ Deps) {}
