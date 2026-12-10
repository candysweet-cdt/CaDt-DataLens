// Package runtimehint 本机运行时缺失时的统一提示与获取途径。
// 纯常量与文案渲染：不 import 任何 internal 包、不持可变状态，任何引擎都可直接用。
package runtimehint

import "strings"

// runtime 是一个本机运行时的获取途径。
type runtime struct {
	winget   string // winget 包 ID（复制即装）
	download string // 官方下载页
}

// lookup 按可执行名返回它所属运行时的获取途径；未知命令返回 false。
func lookup(exe string) (runtime, bool) {
	name := strings.ToLower(strings.TrimSpace(exe))
	for _, ext := range []string{".exe", ".cmd", ".bat", ".com"} {
		name = strings.TrimSuffix(name, ext)
	}
	switch name {
	case "node", "npx", "npm", "pnpm", "yarn", "corepack":
		return runtime{winget: "OpenJS.NodeJS.LTS", download: "https://nodejs.org/download"}, true
	case "python", "python3", "py", "pip", "pip3":
		return runtime{winget: "Python.Python.3.13", download: "https://www.python.org/downloads/"}, true
	case "git":
		return runtime{winget: "Git.Git", download: "https://git-scm.com/downloads"}, true
	case "uv", "uvx":
		return runtime{winget: "astral-sh.uv", download: "https://docs.astral.sh/uv/getting-started/installation/"}, true
	}
	return runtime{}, false
}

// Missing 返回「本机找不到 exe」的统一提示：缺什么、本应用在哪用它、怎么装。
// exe 是配置里写的可执行名或路径，usedFor 说明用途（可空）。
// 带路径分隔符的 exe 按「显式路径不存在」处理——装法对这种情况不适用，缺的是路径本身。
func Missing(exe, usedFor string) string {
	exe = strings.TrimSpace(exe)
	head := "找不到 " + exe
	if usedFor != "" {
		head += "（" + usedFor + "）"
	}
	if strings.ContainsAny(exe, `/\`) {
		return head + "。请确认该路径存在，或改用命令名并确保它在 PATH 里。"
	}
	rt, ok := lookup(exe)
	if !ok {
		return head + "。请确认它已安装并加入 PATH，或在配置里写绝对路径。"
	}
	return head + "。获取方式：winget install --id " + rt.winget + " -e，或到 " + rt.download + " 下载；装完重试。"
}
