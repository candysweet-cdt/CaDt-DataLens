package runtimehint

import (
	"strings"
	"testing"
)

func TestMissingKnownRuntime(t *testing.T) {
	cases := []struct {
		exe          string
		wantWinget   string
		wantDownload string
	}{
		{"node", "OpenJS.NodeJS.LTS", "https://nodejs.org/download"},
		{"npx", "OpenJS.NodeJS.LTS", "https://nodejs.org/download"},
		{"NPX.CMD", "OpenJS.NodeJS.LTS", "https://nodejs.org/download"},
		{"uvx", "astral-sh.uv", "https://docs.astral.sh/uv/getting-started/installation/"},
		{"git", "Git.Git", "https://git-scm.com/downloads"},
		{"python", "Python.Python.3.13", "https://www.python.org/downloads/"},
	}
	for _, tc := range cases {
		t.Run(tc.exe, func(t *testing.T) {
			got := Missing(tc.exe, "本应用用它做某事")
			if !strings.Contains(got, "找不到 "+tc.exe) {
				t.Fatalf("没点名缺失的命令：%s", got)
			}
			if !strings.Contains(got, "本应用用它做某事") {
				t.Fatalf("丢了用途说明：%s", got)
			}
			if !strings.Contains(got, "winget install --id "+tc.wantWinget+" -e") {
				t.Fatalf("缺 winget 装法：%s", got)
			}
			if !strings.Contains(got, tc.wantDownload) {
				t.Fatalf("缺官方下载页：%s", got)
			}
		})
	}
}

func TestMissingUnknownCommand(t *testing.T) {
	got := Missing("my-server", "")
	if strings.Contains(got, "winget") {
		t.Fatalf("未知命令不该给装法：%s", got)
	}
	if !strings.Contains(got, "加入 PATH") {
		t.Fatalf("未知命令该指出 PATH 方向：%s", got)
	}
	if strings.Contains(got, "（）") {
		t.Fatalf("usedFor 为空时不该留空括号：%s", got)
	}
}

func TestMissingExplicitPath(t *testing.T) {
	got := Missing(`C:\Program Files\nodejs\npx.cmd`, "MCP 服务器的启动命令")
	if strings.Contains(got, "winget") {
		t.Fatalf("显式路径不该给装法：%s", got)
	}
	if !strings.Contains(got, "请确认该路径存在") {
		t.Fatalf("显式路径该指向路径本身：%s", got)
	}
}
