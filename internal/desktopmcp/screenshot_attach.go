// screenshot_attach.go：截图直达模型（desktop-mcp-performance 三期）的放行判定。
//
// MCP 结果里的图默认只在文本里给路径，由模型自己再调一轮 read_image。桌面控制的 Screenshot /
// Snapshot 多数时候就是要看画面，这一轮是纯等待：这里告诉 internal/mcp「这次调用的图可以直接
// 给模型看」，它把落了地的图放进 CallResult.Image，前端走 read_image 同一条授权与归一化链附进对话。
package desktopmcp

import (
	"encoding/json"
	"strings"

	"datalens/internal/mcp"
)

// 返回画面本身的两个工具。
var screenshotTools = map[string]bool{"Screenshot": true, "Snapshot": true}

// ImageToModel 是 mcp.Deps.ImageToModel 的实现。三条口径（方案第 4 节）：
//   - 只认本应用管理的配置行，来源判定看内置 wheel 或当前应用自身的 Worker 入口。
//     用户自备的 windows-mcp 照旧只给路径。
//   - 允许 Screenshot / Snapshot。Worker 另允许显式要求视觉兜底的自适应 Observe。
//   - 带 save_path 的调用不附图：那是存文件，不是看画面。
func ImageToModel(cfg mcp.MCPServerConfig, rawName string, args json.RawMessage) bool {
	if mcp.IsDesktopWorker(cfg) {
		switch rawName {
		case "App", "Find", "Click", "Type", "Scroll", "Move", "Shortcut", "MultiEdit", "MultiSelect", "Act", "Batch":
			var fields map[string]any
			if json.Unmarshal(args, &fields) != nil || hasSavePath(args) {
				return false
			}
			after := fields["after"]
			if obj, ok := after.(map[string]any); ok {
				after = obj["observe"]
			}
			return after == "vision"
		}
		if rawName == "Observe" {
			var input struct {
				Vision bool   `json:"vision_if_empty"`
				Intent string `json:"intent"`
			}
			return json.Unmarshal(args, &input) == nil && input.Vision && input.Intent == "adaptive" && !hasSavePath(args)
		}
		return screenshotTools[rawName] && !hasSavePath(args)
	}
	if !screenshotTools[rawName] || !isOurConfig(cfg) {
		return false
	}
	return !hasSavePath(args)
}

// hasSavePath 看 tools/call 的参数里 save_path 是否非空（空串等于没传）。
func hasSavePath(args json.RawMessage) bool {
	if len(strings.TrimSpace(string(args))) == 0 {
		return false
	}
	var parsed struct {
		SavePath *string `json:"save_path"`
	}
	// 参数不是 JSON 对象（调用层已校验过是合法 JSON，这里只防数组 / 标量）时按没传处理。
	if err := json.Unmarshal(args, &parsed); err != nil {
		return false
	}
	return parsed.SavePath != nil && strings.TrimSpace(*parsed.SavePath) != ""
}
