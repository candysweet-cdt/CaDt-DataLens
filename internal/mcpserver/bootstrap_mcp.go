//go:build mcp

package mcpserver

// bootstrap_mcp.go：MCP 变体（`-tags mcp`，tools/rebuild-exe.ps1 -IncludeMCP）。
//
// v3 内置 MCP server 在 App.Run() 里自动启动（app_info / windows_list /
// window_control / js_eval / dom_html / dom_query / mouse_* / keyboard_*），
// 外部 MCP 客户端（Streamable HTTP）可以直接驱动应用界面；只能用环境变量配置，
// 没有运行期开关。所以该能力做成**构建变体**：标准构建（无 -tags mcp）完全不
// 含这个端点（桩见 bootstrap_noop.go）；要用的机器用 `-IncludeMCP` 出变体包。
//
// 这里在 Run 之前准备好令牌与端口：令牌随机生成并持久化到应用数据目录
// mcp-server.json（0600），端口被占用时向后探测空闲端口；连接信息写进同一个
// 文件，供外部客户端配置。js_eval 等于在页面里执行任意 JS——变体只建议在
// 受信机器上使用，所以只绑回环地址。

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"datalens/internal/atomfile"
)

// Bootstrap 为 v3 内置 MCP server 准备环境变量与连接信息文件。
// 必须在 application.New 之前调用（v3 在 Run 内读取 WAILS_MCP_* 配置）。
func Bootstrap(deps Deps) {
	if deps.Logf == nil {
		panic("mcpserver.Bootstrap：Deps.Logf 未注入（变体构建下日志出口是必需项）")
	}
	if deps.DataRoot == "" {
		return
	}
	cfg := loadCfg(deps.DataRoot)
	if cfg.Token == "" {
		token, err := newToken()
		if err != nil {
			deps.Logf("warn", "MCP 令牌生成失败：%v", err)
			return
		}
		cfg.Token = token
	}
	// 端口被占就向后找空闲位：v3 server 绑定失败会让 App.Run 直接报错退出。
	fallback := false
	if !portFree(cfg.Host, cfg.Port) {
		// 端口被占：可能是第一实例已经握着它（单实例锁在 bootstrap 之后才检查），
		// 也可能是别的程序。向后找一个空闲位，但不回写配置文件——否则第二实例
		// 会把 mcp-server.json 改写成没人监听的端口（审查 P1-3）。
		found := pickFallbackPort(cfg.Port, func(port int) bool {
			return portFree(cfg.Host, port)
		})
		if found == 0 {
			// 连续多个端口全占用：让 v3 server 用系统分配的空闲端口
			//（WAILS_MCP_PORT=0），绝不能回落到已判占用的首选端口让整个应用启动失败。
			os.Setenv("WAILS_MCP_HOST", cfg.Host)
			os.Setenv("WAILS_MCP_PORT", "0")
			deps.Logf("warn", "MCP 端口 %d 起连续 %d 个均被占用：改由系统分配端口，端点以运行日志为准", cfg.Port, portProbeRange)
			return
		}
		cfg.Port = found
		fallback = true
	}
	os.Setenv("WAILS_MCP_HOST", cfg.Host)
	os.Setenv("WAILS_MCP_PORT", strconv.Itoa(cfg.Port))
	os.Setenv("WAILS_MCP_TOKEN", cfg.Token)

	if fallback {
		deps.Logf("warn", "MCP 端口被占用，本次改用 %d（不改写 %s，避免污染第一实例的连接信息）", cfg.Port, infoFileName)
		return
	}
	endpoint := writeInfo(deps.DataRoot, cfg)
	deps.Logf("info", "MCP server 端点：%s（令牌见 %s）", endpoint, infoFileName)
}

// newToken 生成 24 字节随机十六进制令牌。
func newToken() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// writeInfo 把连接信息写进 mcp-server.json（0600），返回端点 URL。写盘失败不改引导
// 结果（环境变量已就绪，端点另有一行日志），与下沉前一致。
//
// 该文件会被外部脚本/客户端读取，内容保持 ASCII：避免读取方编码口径不一致。
func writeInfo(root string, cfg serverConfig) string {
	endpoint := fmt.Sprintf("http://%s:%d/mcp", cfg.Host, cfg.Port)
	// 固定结构体的编码不会失败，忽略返回值即可；写盘失败也不回滚引导（环境变量已就绪）。
	payload, _ := json.MarshalIndent(struct {
		Endpoint string `json:"endpoint"`
		Port     int    `json:"port"`
		Token    string `json:"token"`
		Note     string `json:"note"`
	}{
		Endpoint: endpoint,
		Port:     cfg.Port,
		Token:    cfg.Token,
		Note:     "Fill endpoint/token into your MCP client (Streamable HTTP). js_eval can run arbitrary JS in the page: only use on trusted machines. Delete this file and restart the app to rotate the token.",
	}, "", "  ")
	_ = atomfile.WriteFileAtomicMode(filepath.Join(root, infoFileName), payload, 0600)
	return endpoint
}
