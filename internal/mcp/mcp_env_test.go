// mcp_env_test.go：MCP 子进程环境清洗的表驱动测试。
package mcp

import (
	"strings"
	"testing"
)

func TestMCPChildEnvScrub(t *testing.T) {
	// 布景：父进程环境里的典型密钥与运行必需变量
	t.Setenv("GITHUB_TOKEN", "gh_secret")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "aws_secret")
	t.Setenv("DB_PASSWORD", "db_secret")
	t.Setenv("SSH_AUTH_SOCK", "/tmp/agent.sock") // 误杀案例：匹配 AUTH
	t.Setenv("MY_API_KEY", "key_secret")
	t.Setenv("PATH", `C:\Windows\system32`)
	t.Setenv("TEMP", `C:\Temp`)
	t.Setenv("CADT_PRIVATE_FLAG", "1") // 本应用私有变量

	env := mcpChildEnv(nil, nil)
	envMap := map[string]string{}
	for _, kv := range env {
		name, value, ok := splitEnvKV(kv)
		if !ok {
			continue
		}
		envMap[name] = value
	}

	// 被过滤：疑似密钥 + 本应用私有变量
	for _, name := range []string{"GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD", "MY_API_KEY", "SSH_AUTH_SOCK", "CADT_PRIVATE_FLAG"} {
		if _, kept := envMap[name]; kept {
			t.Errorf("疑似密钥 %q 应被过滤，却传给了子进程", name)
		}
	}
	// 保留：运行必需
	if envMap["PATH"] != `C:\Windows\system32` {
		t.Errorf("PATH 应保留，实际：%q", envMap["PATH"])
	}
	if envMap["TEMP"] != `C:\Temp` {
		t.Errorf("TEMP 应保留，实际：%q", envMap["TEMP"])
	}
}

func TestMCPChildEnvExplicitOverrides(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "gh_secret")
	t.Setenv("PATH", `C:\Windows\system32`)

	env := mcpChildEnv(map[string]string{
		"GITHUB_TOKEN": "explicit_token", // 显式 env 不受过滤（用户的授权行为）
		"PATH":         `D:\custom`,      // 显式覆盖继承值且不产生重复键
	}, nil)
	countToken, countPath := 0, 0
	for _, kv := range env {
		name, value, _ := splitEnvKV(kv)
		switch name {
		case "GITHUB_TOKEN":
			countToken++
			if value != "explicit_token" {
				t.Errorf("显式 token 应覆盖继承值，实际：%q", value)
			}
		case "PATH":
			countPath++
			if value != `D:\custom` {
				t.Errorf("显式 PATH 应覆盖继承值，实际：%q", value)
			}
		}
	}
	if countToken != 1 {
		t.Errorf("GITHUB_TOKEN 应恰好出现一次，实际 %d 次", countToken)
	}
	if countPath != 1 {
		t.Errorf("PATH 应恰好出现一次，实际 %d 次", countPath)
	}
}

// dpapi:<id> 的 env 值在 spawn 前解密注入；解密失败时整条不注入（不把引用当密钥发出去）。
func TestMCPChildEnvResolvesDpapiRef(t *testing.T) {
	env := mcpChildEnv(map[string]string{
		"BRIDGE_API_KEY": "dpapi:source-env-bridge-BRIDGE_API_KEY",
	}, func(ref string) string {
		if ref == "dpapi:source-env-bridge-BRIDGE_API_KEY" {
			return "sk-plain"
		}
		return ""
	})
	found := ""
	for _, kv := range env {
		name, value, _ := splitEnvKV(kv)
		if name == "BRIDGE_API_KEY" {
			found = value
		}
	}
	if found != "sk-plain" {
		t.Fatalf("dpapi 引用应被解密注入，实际 %q", found)
	}
	unresolved := mcpChildEnv(map[string]string{"BRIDGE_API_KEY": "dpapi:missing"}, func(string) string { return "" })
	for _, kv := range unresolved {
		if strings.HasPrefix(kv, "BRIDGE_API_KEY=") {
			t.Fatalf("解密失败时不应注入引用原值：%q", kv)
		}
	}
}

func splitEnvKV(kv string) (name, value string, ok bool) {
	for i := 0; i < len(kv); i++ {
		if kv[i] == '=' {
			return kv[:i], kv[i+1:], true
		}
	}
	return "", "", false
}
