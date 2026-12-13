// worker.go：为实验性 Worker 生成独立配置，不覆盖用户的 Python 配置。
// 只继承逐项明确启用的同名工具，新增工具必须显式选择。
package desktopmcp

import (
	"errors"
	"os"
	"runtime"

	"datalens/internal/mcp"
)

func workerCatalog() []ToolInfo {
	if runtime.GOOS != "windows" {
		return nil
	}
	tools := []ToolInfo{
		{Name: "Observe", Note: "精简观察与控件引用，可显式请求视觉兜底"},
		{Name: "Act", Risk: "high", Note: "操作前台唯一控件"},
		{Name: "Verify", Note: "只读复核操作结果"},
		{Name: "Batch", Risk: "high", Note: "连续执行最多 8 步，失败即停"},
		{Name: "AppRead", Note: "只读获取前台资源管理器、浏览器或 Excel 内容"},
		{Name: "ListWindows", Note: "列出可见窗口"},
	}
	for _, tool := range AllTools {
		switch tool.Name {
		case "PowerShell", "Registry", "Process", "FileSystem", "Notification":
			continue
		case "Scrape":
			tool.Note = "读取浏览器可访问性树中的页面正文"
		case "ControlStatus":
			tool.Note = "查看急停键与失败冷却时间"
		case "App":
			tool.Note = "启动已登记应用、切换或调整窗口"
		}
		tools = append(tools, tool)
	}
	return tools
}

func DefaultWorkerNames() []string {
	var names []string
	for _, t := range workerCatalog() {
		names = append(names, t.Name)
	}
	return names
}

func WorkerConfig(selected []string) (mcp.MCPServerConfig, error) {
	if runtime.GOOS != "windows" {
		return mcp.MCPServerConfig{}, errors.New("内置桌面执行器仅支持 Windows")
	}
	exe, err := os.Executable()
	if err != nil {
		return mcp.MCPServerConfig{}, err
	}
	cfg := mcp.MCPServerConfig{Command: exe, Args: []string{"--desktop-worker"}, CallTimeoutMs: 45000, CloseTimeoutMs: 1200,
		Notes: "仅操作授权的前台目标。优先 Observe、Act、Verify。未确认时只读复核，勿重放。Ctrl+Alt+F10 可紧急停止。"}
	available := map[string]bool{}
	for _, tool := range workerCatalog() {
		available[tool.Name] = true
	}
	for _, name := range selected {
		if !available[name] {
			continue
		}
		cfg.EnabledTools = append(cfg.EnabledTools, name)
		delete(available, name)
	}
	return cfg, nil
}
