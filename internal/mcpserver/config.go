package mcpserver

// config.go：mcp-server.json 的读写与端口探测。纯文件 / socket 逻辑，不带 build
// tag——标准构建里没有调用方（由链接器丢弃），但门禁的默认 `go test ./...` 能覆盖它；
// 放进 `//go:build mcp` 文件的话，这些用例要显式带标签才会跑，等于从未被验证。

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strconv"
)

const (
	// listenHost 只绑回环地址：js_eval 可执行任意 JS，变体不应暴露到网络上。
	listenHost = "127.0.0.1"
	// listenPort 是首选端口，被占用时向后探测。
	listenPort = 9099
	// portProbeRange 是向后探测的窗口大小。
	portProbeRange = 20
	// infoFileName 是连接信息文件名（落在应用数据目录）。
	infoFileName = "mcp-server.json"
)

// serverConfig 是 mcp-server.json 的内容与运行期端口/令牌的组合。
type serverConfig struct {
	Host  string `json:"-"`
	Port  int    `json:"port"`
	Token string `json:"token"`
}

// loadCfg 读回上次持久化的端口与令牌；文件缺失、损坏或端口非法时回落到默认值，
// 令牌为空表示需要重新生成。
func loadCfg(root string) serverConfig {
	cfg := serverConfig{Host: listenHost, Port: listenPort}
	raw, err := os.ReadFile(filepath.Join(root, infoFileName))
	if err != nil {
		return cfg
	}
	var saved serverConfig
	if json.Unmarshal(raw, &saved) != nil {
		return cfg
	}
	if saved.Port > 0 {
		cfg.Port = saved.Port
	}
	cfg.Token = saved.Token
	return cfg
}

// portFree 试绑一次确认端口可用（v3 server 绑定失败会让 App.Run 直接报错退出）。
func portFree(host string, port int) bool {
	l, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return false
	}
	_ = l.Close()
	return true
}

// pickFallbackPort 只探测首选端口之后的候选，返回第一个可用端口。
// 首选端口已判占用，重试它可能误走回退而漏写连接信息文件。
func pickFallbackPort(preferred int, isFree func(int) bool) int {
	for offset := 1; offset <= portProbeRange; offset++ {
		port := preferred + offset
		if isFree(port) {
			return port
		}
	}
	return 0
}
