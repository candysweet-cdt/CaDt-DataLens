//go:build windows

package engine

// adapters.go：只读前台应用路由。能力由实际进程和窗口类决定，模型不能指定适配器。
// 不调用 shell 命令或启动应用。读失败时告知可用的通用观察入口。
import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

func appReadSchema() map[string]any {
	schema := objSchema(map[string]any{
		"window":    strProp("Unique foreground title regex."),
		"operation": strProp("capabilities (default), controls, folder (visible items and address if available), tabs (visible browser tabs), page (accessible text), range (Excel Value2). Use only advertised operations."),
		"range":     strProp("Excel only: A1 or A1:D100 in the active sheet. Up to 1000 cells."),
		"max_chars": intProp("page only, 1..64000"),
	}, []string{"window"})
	schema["additionalProperties"] = false
	return schema
}

type appReader struct {
	Name       string   `json:"adapter"`
	Operations []string `json:"operations"`
}

func readerFor(exe, class string) appReader {
	r := appReader{"generic", []string{"controls"}}
	switch {
	case exe == "explorer.exe" && (class == "cabinetwclass" || class == "explorewclass"):
		r.Name = "explorer"
		r.Operations = append(r.Operations, "folder")
	case exe == "excel.exe" && class == "xlmain":
		r.Name = "excel"
		r.Operations = append(r.Operations, "range")
	case (exe == "chrome.exe" || exe == "msedge.exe") && strings.HasPrefix(class, "chrome_widgetwin_") || exe == "firefox.exe" && class == "mozillawindowclass":
		r.Name = "browser"
		r.Operations = append(r.Operations, "tabs", "page")
	}
	return r
}

func appJSON(data any) callResult {
	b, err := json.Marshal(data)
	if err != nil || len(b) > 256*1024 {
		return errResult("应用返回结果过大或无法编码，请缩小范围")
	}
	return textResult(string(b))
}

func (s *probeServer) toolAppRead(args map[string]any) callResult {
	pattern, ok := args["window"].(string)
	if !ok || strings.TrimSpace(pattern) == "" {
		return paramError("需要明确 window")
	}
	op := "capabilities"
	if raw, given := args["operation"]; given {
		op, ok = raw.(string)
		if !ok {
			return paramError("operation 需要字符串")
		}
		switch op {
		case "capabilities", "controls", "folder", "tabs", "page", "range":
		default:
			return paramError("未知 AppRead operation")
		}
	}
	for k := range args {
		if k == "window" || k == "operation" || op == "range" && k == "range" || op == "page" && k == "max_chars" {
			continue
		}
		return paramError("未知参数 " + k)
	}
	win, err := s.toolWindow(pattern)
	if err != nil || foregroundWindow() != win.HWND {
		return errResult("必须唯一匹配当前前台窗口")
	}
	reader := readerFor(adapterProcess(win.PID), nativeClass(win.HWND))
	if op == "capabilities" {
		return appJSON(reader)
	}
	if !slices.Contains(reader.Operations, op) {
		return errResult("当前应用不支持该操作，可使用 controls")
	}
	var result callResult
	switch op {
	case "controls":
		result = s.observeBound(win, "auto")
	case "page":
		req := map[string]any{"window": pattern, "use_dom": true}
		if v, given := args["max_chars"]; given {
			if v == nil {
				return errResult("max_chars 需要整数")
			}
			req["max_chars"] = v
		}
		result = s.toolScrape(req)
	default:
		c, err := s.client()
		if err != nil {
			return errResult(err.Error())
		}
		if op == "range" {
			result = readExcel(c, win, strArg(args, "range"))
		} else {
			result = readAppItems(c, win, op)
		}
	}
	if now, e := inspectWindow(win.HWND); e != nil || now != win || foregroundWindow() != win.HWND {
		return errResult("应用窗口变化，丢弃结果")
	}
	return result
}

type appItem struct {
	Name     string `json:"name"`
	Selected string `json:"selected"`
}

// 只收集文档之外的浏览器标签和资源管理器文件列表，不把网页模拟标签当浏览器标签。
func readAppItems(c *uiaClient, w windowInfo, op string) callResult {
	items := []appItem{}
	address := ""
	blocked := -1
	scan, err := c.walkTree(w.HWND, walkOpts{Lean: true}, func(e obj, n Node) (bool, error) {
		if blocked >= 0 && n.Depth > blocked {
			return false, nil
		}
		blocked = -1
		if n.Role == "document" {
			blocked = n.Depth
			return false, nil
		}
		if n.Name == "" || n.Offscreen || n.Rect.Empty() {
			return false, nil
		}
		if op == "folder" && n.Role == "toolbar" {
			for _, prefix := range []string{"地址:", "地址：", "Address:"} {
				if strings.HasPrefix(n.Name, prefix) {
					address = strings.TrimSpace(strings.TrimPrefix(n.Name, prefix))
				}
			}
		}
		if op == "tabs" && n.Role == "tabitem" || op == "folder" && (n.Role == "listitem" || n.Role == "dataitem") {
			if len(items) >= 250 {
				return false, fmt.Errorf("可见项过多")
			}
			items = append(items, appItem{n.Name, formState(e, "radiobutton")})
		}
		return false, nil
	})
	if err != nil || scan.Stop != "" {
		return errResult("应用列表读取不完整，请改用 controls")
	}
	source := "visible UIA"
	if op == "folder" {
		var path string
		err = c.do(func() error { path = shellFolderPath(w); return nil })
		if err == nil && path != "" {
			address = path
			source = "Shell + visible UIA"
		}
	}
	return appJSON(map[string]any{"source": source, "address": address, "items": items})
}
