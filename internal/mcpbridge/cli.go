// cli.go：`datalens mcp-bridge` 子命令的解析与入口。
//
// 桥是同 exe 的 headless 子命令（stdio MCP），由主程序在创建来源时以
// command=os.Executable() + args=["mcp-bridge","--config",…] 拉起。
package mcpbridge

import (
	"errors"
	"os"
	"strings"
)

// Usage 顶层 --help 的桥段（cli_help_guard_test.go 双向对账）。
const Usage = "  datalens mcp-bridge --config <bridge.json>   启动 HTTP 工具桥（stdio MCP，配置驱动）"

// ParseArgs 识别 `mcp-bridge` 子命令；返回配置路径。
func ParseArgs(args []string) (configPath string, isBridge bool, err error) {
	if len(args) == 0 || strings.TrimSpace(args[0]) != "mcp-bridge" {
		return "", false, nil
	}
	path := ""
	for i := 1; i < len(args); i++ {
		switch args[i] {
		case "--config", "-c":
			if path != "" {
				return "", true, errors.New("--config 不能重复指定")
			}
			if i+1 >= len(args) || strings.HasPrefix(args[i+1], "-") || strings.TrimSpace(args[i+1]) == "" {
				return "", true, errors.New("缺少 --config 的路径")
			}
			path = strings.TrimSpace(args[i+1])
			i++
		case "--help", "-h":
			return "", true, nil
		default:
			return "", true, errors.New("mcp-bridge 不认识的参数：" + args[i])
		}
	}
	if path == "" {
		return "", true, errors.New("mcp-bridge 需要 --config <bridge.json>")
	}
	return path, true, nil
}

// RunCLI 执行桥子命令；返回进程退出码。
func RunCLI(configPath, version string) int {
	return Run(configPath, version, os.Stdin, os.Stdout, os.Stderr)
}
