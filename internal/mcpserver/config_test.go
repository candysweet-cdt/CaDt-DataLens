package mcpserver

// config_test.go：mcp-server.json 读回与端口探测的表驱动用例。
//
// 这两个函数是变体引导里唯一有分支的纯逻辑（令牌生成、环境变量、日志出口都是
// 直通），下沉前没有测试覆盖；放在不带 build tag 的文件里，门禁的默认
// `go test ./...` 就能跑到。

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadCfg(t *testing.T) {
	cases := []struct {
		name      string
		content   string // 空表示不建文件
		wantPort  int
		wantToken string
	}{
		{name: "文件缺失", content: "", wantPort: listenPort, wantToken: ""},
		{name: "损坏的 JSON", content: "{not json", wantPort: listenPort, wantToken: ""},
		{name: "端口为 0 回落到默认", content: `{"port":0,"token":"t"}`, wantPort: listenPort, wantToken: "t"},
		{name: "负端口回落到默认", content: `{"port":-1,"token":"t"}`, wantPort: listenPort, wantToken: "t"},
		{name: "读回上次的端口与令牌", content: `{"port":9123,"token":"abc"}`, wantPort: 9123, wantToken: "abc"},
		{name: "只有端口没有令牌", content: `{"port":9124}`, wantPort: 9124, wantToken: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			if tc.content != "" {
				path := filepath.Join(root, infoFileName)
				if err := os.WriteFile(path, []byte(tc.content), 0o600); err != nil {
					t.Fatalf("准备 %s 失败：%v", path, err)
				}
			}
			got := loadCfg(root)
			if got.Host != listenHost {
				t.Errorf("host = %q，期望 %q（只绑回环）", got.Host, listenHost)
			}
			if got.Port != tc.wantPort {
				t.Errorf("port = %d，期望 %d", got.Port, tc.wantPort)
			}
			if got.Token != tc.wantToken {
				t.Errorf("token = %q，期望 %q", got.Token, tc.wantToken)
			}
		})
	}
}

// busyPort 占住一个回环端口并返回端口号，测试结束时释放。
func busyPort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("占用回环端口失败：%v", err)
	}
	t.Cleanup(func() { _ = l.Close() })
	return l.Addr().(*net.TCPAddr).Port
}

// freePort 让系统分配一个回环端口后立刻释放，得到一个「刚被证明可绑」的端口号。
func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("获取空闲端口失败：%v", err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	if err := l.Close(); err != nil {
		t.Fatalf("释放探测端口 %d 失败：%v", port, err)
	}
	return port
}

func TestPortFree(t *testing.T) {
	if !portFree(listenHost, freePort(t)) {
		t.Error("portFree 对刚释放的端口返回 false")
	}
	busy := busyPort(t)
	if portFree(listenHost, busy) {
		t.Errorf("portFree(%d) = true，期望 false（该端口正被本测试占用）", busy)
	}
}

func TestPickFallbackPort(t *testing.T) {
	cases := []struct {
		name       string
		freePort   int
		want       int
		wantProbes int
	}{
		{"从下一个端口开始", listenPort + 1, listenPort + 1, 1},
		{"包含最后一个候选端口", listenPort + 20, listenPort + 20, 20},
		{"首选端口重新空闲也不重试", listenPort, 0, 20},
		{"超出探测范围", listenPort + 21, 0, 20},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			probes := 0
			got := pickFallbackPort(listenPort, func(port int) bool {
				probes++
				if port != listenPort+probes {
					t.Fatalf("第 %d 次探测端口 = %d，期望 %d", probes, port, listenPort+probes)
				}
				return port == tc.freePort
			})
			if got != tc.want || probes != tc.wantProbes {
				t.Fatalf("端口和探测次数 = (%d, %d)，期望 (%d, %d)", got, probes, tc.want, tc.wantProbes)
			}
		})
	}
}
