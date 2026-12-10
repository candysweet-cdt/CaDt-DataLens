package main

// embed_assets.go：内嵌资源的根壳（`//go:embed` 路径必须以包目录为基准，
// 所以这些 embed.FS 变量只能留在仓库根，资源本体由各 internal 包消费）。
//
// 三份资源合并前各占一个文件（skills.go / mcp_samples.go / desktop_mcp.go），
// 都只是「embed + 注入 + 少量装配」。分节标题保留原文件名便于追溯。

import (
	"embed"

	"datalens/internal/desktopmcp"
	"datalens/internal/gitguard"
	"datalens/internal/mcp"
	"datalens/internal/mcpsamples"
	"datalens/internal/skills"
)

// ---- 内置技能（原 skills.go）----

//go:embed all:docs/skills
var skillAssets embed.FS

// ---- 内置 MCP 示例脚本（原 mcp_samples.go）----

//go:embed docs/mcp-samples/tts-sapi.ps1 docs/mcp-samples/ocr-windows.ps1 docs/mcp-samples/asr-whisper.py
var mcpSampleFS embed.FS

// ---- 内置桌面控制组件（原 desktop_mcp.go）----

//go:embed docs/mcp-desktop/windows_mcp-0.8.9+p5-py3-none-any.whl
var desktopMcpFS embed.FS

// ---- 内置 Git 守卫脚本（与四个 harness 共用同一份规则真源）----

//go:embed tools/hooks/git-guard.mjs
var gitGuardFS embed.FS

func init() {
	skills.Embedded = skillAssets

	// Git 守卫脚本：AI 的 run_command / background_command 起进程前跑它（gitguard_app.go）。
	// 释放在 <appdata>/guards/ 由引擎按内容比对自愈，所以这里只给只读资源，不管落盘时机。
	gitguard.Embedded = gitGuardFS

	mcpsamples.Embedded = mcpSampleFS
	// 启动前自愈在 prepareMCPServers 里组合注入（与内置桌面 wheel 共用一个
	// mcp.PrepareServer 钩子）：脚本被存储清理删掉 / 版本升级换了目录时，按 mcp.json
	// 里的原路径补回，否则已注册的示例服务器会初始化失败十次后放弃
	// （见 storage specs 的 builtin-mcp-samples）。

	desktopmcp.Embedded = desktopMcpFS
	// 内置示例自愈（prepareMCPServers）在 app_core.go 的 NewApp 里随 mcp.Client 注入；
	// 桌面组件的日志与安装进度事件也随 desktopmcp.Deps 注入（mcpDesktopDeps）。
}

// MCPInstallSample 覆盖内嵌 *mcpsamples.Samples 的提升方法：释放脚本 + 写盘之后，把 mcp.json
// 现状应用到运行态管理器。其它写盘路径（MCPWriteConfig / MCPSetServerEnabled）自带 ApplyConfig；
// 只有示例安装绕过 Client 直接写盘，漏了这步新 server 不进 m.servers，MCPSnapshot 的惰性启动
// 看不到它、也不发 mcp-tools-changed——表现就是「装好了列表不刷新，退出重进才出现」。
func (a *App) MCPInstallSample(id string) (map[string]interface{}, error) {
	result, err := a.Samples.MCPInstallSample(id)
	if err != nil {
		return nil, err
	}
	// 示例安装绕过 Client 直接写 mcp.json，而运行态已改读 tools.json（v2）：
	// 先把 mcp.json 同步进 v2，再让运行态按 v2 重建。少这一步的表现是「装好了列表不刷新」。
	if a.toolRunner != nil {
		if cfg, readErr := a.Client.MCPGetConfig(); readErr != nil {
			writeAppLog("warn", "MCP 示例安装后读取 mcp.json 失败：%v", readErr)
		} else if saveErr := a.toolRunner.MCPServersSave(cfg); saveErr != nil {
			writeAppLog("warn", "MCP 示例安装后同步到 tools.json 失败：%v", saveErr)
		}
	}
	// 应用失败不回滚已写盘的配置（脚本与条目已落盘，重启仍生效），只记日志；前端安装后
	// 的 refreshMcpConfig 兜底拉取也会再试一次。
	if err := mcp.ApplyConfigFromDisk(a.Client); err != nil {
		writeAppLog("warn", "MCP 示例安装后应用配置失败：%v", err)
	}
	return result, nil
}

// prepareMCPServers 是所有内嵌 MCP 资源家族共用的 spawn 前自愈入口。
func prepareMCPServers(cfg mcp.MCPServerConfig, deps mcpsamples.Deps, desktopDeps desktopmcp.Deps) {
	mcpsamples.EnsureServerScript(cfg, deps)
	desktopmcp.EnsureServerWheel(cfg, desktopDeps)
}
