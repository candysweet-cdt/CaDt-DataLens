// Package mcpserver 是 `-tags mcp` 构建变体的启动引导：v3 内置 MCP server 的
// 令牌生成、端口探测与连接信息落盘。
//
// 能力做成构建变体的原因见 docs/finished-plans/app-mcp-server.md：js_eval 等于
// 在页面里执行任意 JS，标准构建（无 -tags mcp）完全不编译这个端点。
//
// 分层：本包是 L1 引擎——不认识 Wails、不认识根 App，只在 Bootstrap 里做
// 「写环境变量 + 写连接信息文件」，宿主能力（应用数据目录、日志出口）全部经
// Deps 注入。根 main 在 application.New 之前调用 Bootstrap。
package mcpserver

// Deps 是引导所需的宿主能力，由根组合根注入。
type Deps struct {
	// DataRoot 是应用数据目录（mcp-server.json 落在这里）。为空表示拿不到可落盘
	// 的位置，引导整体跳过（与下沉前的 appDataRoot() == "" 行为一致）。
	DataRoot string
	// Logf 是运行日志出口，签名与根包的 writeAppLog 一致。变体构建下必填：
	// 缺失时 Bootstrap 直接 panic，否则端点写在哪、端口为何回退都无从查起。
	Logf func(level, format string, args ...any)
}
