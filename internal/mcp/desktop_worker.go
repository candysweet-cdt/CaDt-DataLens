// desktop_worker.go：仅识别当前应用自身的 stdio 桌面 Worker。
// 每个子进程绑定一个所有者。断线后由新进程重新建立会话，不重放旧请求。
package mcp

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// 禁用正文读取时，普通文本等待仍可使用 UIA。显式申请网页正文则在输入前拒绝。
func scopeDesktopWait(name string, args json.RawMessage, enabled []string) (json.RawMessage, error) {
	if slices.Contains(enabled, "Scrape") || len(args) == 0 || (name != "WaitFor" && name != "Batch") {
		return args, nil
	}
	var fields map[string]any
	if err := json.Unmarshal(args, &fields); err != nil {
		return nil, err
	}
	waits := []map[string]any{}
	if name == "WaitFor" {
		waits = append(waits, fields)
	} else {
		steps, _ := fields["actions"].([]any)
		for _, raw := range steps {
			step, _ := raw.(map[string]any)
			if step["action"] == "wait" {
				waits = append(waits, step)
			}
		}
	}
	if len(waits) == 0 {
		return args, nil
	}
	for _, wait := range waits {
		children, _ := wait["any_of"].([]any)
		for _, raw := range children {
			child, _ := raw.(map[string]any)
			waits = append(waits, child)
		}
	}
	for _, wait := range waits {
		if wait == nil {
			continue
		}
		cond, _ := wait["condition"].(string)
		if strings.EqualFold(strings.ReplaceAll(strings.TrimSpace(cond), "-", "_"), "document_ready") || wait["source"] == "document" || wait["use_dom"] == true {
			return nil, fmt.Errorf("网页正文等待需要先启用 Scrape")
		}
		if wait["source"] == nil || wait["source"] == "auto" || wait["source"] == "" {
			wait["source"] = "uia"
		}
	}
	return json.Marshal(fields)
}

// 复合调用不能绕过逐项工具开关，检查发生在启动和发送输入之前。
func checkDesktopComposition(name string, args json.RawMessage, enabled []string) error {
	var fields map[string]any
	if len(args) == 0 {
		return nil
	}
	if err := json.Unmarshal(args, &fields); err != nil {
		return err
	}
	require := func(tool string) error {
		if !slices.Contains(enabled, tool) {
			return fmt.Errorf("复合操作需要先启用 %s", tool)
		}
		return nil
	}
	after, _ := fields["after"].(string)
	if obj, ok := fields["after"].(map[string]any); ok {
		after = "auto"
		if mode, ok := obj["observe"].(string); ok {
			after = mode
		}
		if obj["wait"] != nil {
			if err := require("WaitFor"); err != nil {
				return err
			}
		}
		if obj["wait"] == "document_ready" {
			if err := require("Scrape"); err != nil {
				return err
			}
		}
	}
	switch after {
	case "vision":
		if err := require("Screenshot"); err != nil {
			return err
		}
	case "document":
		if err := require("Scrape"); err != nil {
			return err
		}
	case "none", "verify", "":
	default:
		if err := require("Observe"); err != nil {
			return err
		}
	}
	if name == "Batch" {
		steps, _ := fields["actions"].([]any)
		for _, raw := range steps {
			step, _ := raw.(map[string]any)
			action, _ := step["action"].(string)
			tool := map[string]string{"click": "Click", "scrape": "Scrape", "wait": "WaitFor", "bind": "Observe"}[action]
			if tool != "" {
				if err := require(tool); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func IsDesktopWorker(cfg MCPServerConfig) bool {
	if cfg.Transport != "" && cfg.Transport != "stdio" || len(cfg.Args) != 1 || cfg.Args[0] != "--desktop-worker" || !filepath.IsAbs(cfg.Command) {
		return false
	}
	exe, err := os.Executable()
	return err == nil && filepath.Clean(cfg.Command) == filepath.Clean(exe)
}

// desktopWorkerTimeoutExitCode 与 tools/desktop-probe/engine/worker.go 的 workerExitTimeout
// 约定一致（两个独立模块无法共享常量）：Worker 因单次工具/UIA 超时自行退出。
// 宿主据此按「待机可唤醒」收尾（不给 workerStopped、不撤工具）；其余退出码走异常掉线。
const desktopWorkerTimeoutExitCode = 75

// desktopWorkerTimeoutReason 是传输层识别超时退出码后交给管理器的原因文本。
const desktopWorkerTimeoutReason = "desktop-worker-timeout"

func (c *mcpClient) claimDesktop(owner string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if strings.TrimSpace(owner) == "" || len(owner) > 256 {
		return errors.New("桌面 Worker 需要控制会话")
	}
	if c.desktopOwner != "" && c.desktopOwner != owner {
		return errors.New("其他会话正在控制桌面")
	}
	c.desktopOwner = owner
	return nil
}

// desktopPayload 剥掉前端注入的宿主私有字段（会话归属与控制档位），不让它们进 Worker 参数。
func desktopPayload(args json.RawMessage) (owner, scope string, clean json.RawMessage) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(args, &fields) != nil {
		return "", "", args
	}
	_, hasOwner := fields["__cadtDesktopSession"]
	_, hasScope := fields["__cadtDesktopScope"]
	_, hasReview := fields["__cadtDesktopReview"]
	if !hasOwner && !hasScope && !hasReview {
		return "", "", args
	}
	if hasOwner && json.Unmarshal(fields["__cadtDesktopSession"], &owner) != nil {
		owner = ""
	}
	if hasScope && json.Unmarshal(fields["__cadtDesktopScope"], &scope) != nil {
		scope = ""
	}
	delete(fields, "__cadtDesktopSession")
	delete(fields, "__cadtDesktopScope")
	delete(fields, "__cadtDesktopReview")
	clean, _ = json.Marshal(fields)
	return owner, scope, clean
}
