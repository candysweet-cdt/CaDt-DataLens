//go:build windows

package main

// mcp.go：最小 stdio MCP server（Snapshot / Find / Click / Type / Scroll / Screenshot）。
// 协议按本应用 internal/mcp 的客户端口径：initialize → notifications/initialized →
// tools/list → tools/call，结果形状 {content:[{type,text|mimeType+data}],isError}。

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"os"
	"strings"
	"sync"
)

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type contentItem struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
}

type callResult struct {
	Content []contentItem `json:"content"`
	IsError bool          `json:"isError,omitempty"`
}

type toolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

var probeTools = []toolDef{
	{
		Name: "Snapshot",
		Description: "Read the accessibility tree of a window (default: foreground window). Returns an indented text tree of controls with " +
			"role/name/rect. Set include_actions=true only when you need the supported UIA patterns echoed per node (slower). " +
			"Use Find when the target control name is known; use Screenshot for visual-only tasks.",
		InputSchema: objSchema(map[string]any{
			"window":            strProp("Window title substring. Omit for the foreground window."),
			"depth":             intProp("Max tree depth (default 14)."),
			"max_nodes":         intProp("Max visited nodes (default 400)."),
			"include_offscreen": boolProp("Include offscreen elements (default false)."),
			"include_actions":   boolProp("Probe UIA patterns per node (slow; default false)."),
		}, nil),
	},
	{
		Name: "Find",
		Description: "Find controls by name inside a window. action=list returns matches; action=click/invoke/value/toggle/expand/select " +
			"acts only when the match is unique. Prefer this over Snapshot when the control name is known.",
		InputSchema: objSchema(map[string]any{
			"window": strProp("Window title substring. Omit for the foreground window."),
			"name":   strProp("Control name (exact or substring)."),
			"exact":  boolProp("Match the whole name when true (default false)."),
			"role":   strProp("Optional control type filter, e.g. button/edit."),
			"action": strProp("list | click | invoke | value | toggle | expand | select (default list)."),
			"value":  strProp("Value for action=value."),
		}, []string{"name"}),
	},
	{
		Name:        "Click",
		Description: "Click absolute screen coordinates (physical pixels) via SendInput.",
		InputSchema: objSchema(map[string]any{
			"x":      intProp("Screen X."),
			"y":      intProp("Screen Y."),
			"button": strProp("left (default) or right."),
		}, []string{"x", "y"}),
	},
	{
		Name:        "Type",
		Description: "Type Unicode text into the focused control via SendInput (KEYEVENTF_UNICODE).",
		InputSchema: objSchema(map[string]any{
			"text": strProp("Text to type."),
		}, []string{"text"}),
	},
	{
		Name:        "Scroll",
		Description: "Scroll the wheel at a screen point or the current cursor position. Positive notches scroll up.",
		InputSchema: objSchema(map[string]any{
			"x":       intProp("Screen X (optional)."),
			"y":       intProp("Screen Y (optional)."),
			"notches": intProp("Wheel notches (default -3, i.e. scroll down)."),
		}, nil),
	},
	{
		Name:        "Screenshot",
		Description: "Capture the full screen or one window to PNG. Without save_path the image is returned as an image content block; with save_path only the file is written.",
		InputSchema: objSchema(map[string]any{
			"window":    strProp("Window title substring (optional; default whole screen)."),
			"save_path": strProp("Optional absolute PNG path."),
		}, nil),
	},
	{
		Name:        "ListWindows",
		Description: "List visible top-level windows with title, hwnd and rect (z-order, front first).",
		InputSchema: objSchema(map[string]any{}, nil),
	},
}

func strProp(desc string) map[string]any  { return map[string]any{"type": "string", "description": desc} }
func intProp(desc string) map[string]any  { return map[string]any{"type": "integer", "description": desc} }
func boolProp(desc string) map[string]any { return map[string]any{"type": "boolean", "description": desc} }

func objSchema(props map[string]any, required []string) map[string]any {
	schema := map[string]any{"type": "object", "properties": props}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

type probeServer struct {
	mu    sync.Mutex
	uia   *uiaClient
	uiaErr error
}

func (s *probeServer) client() (*uiaClient, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.uia != nil {
		return s.uia, nil
	}
	if s.uiaErr != nil {
		return nil, s.uiaErr
	}
	c, err := newUIAClient()
	if err != nil {
		s.uiaErr = err
		return nil, err
	}
	s.uia = c
	return c, nil
}

func runMCP() error {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 64*1024), 64*1024*1024)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	srv := &probeServer{}

	write := func(resp rpcResponse) {
		resp.JSONRPC = "2.0"
		raw, err := json.Marshal(resp)
		if err != nil {
			fmt.Fprintf(os.Stderr, "[probe mcp] marshal: %v\n", err)
			return
		}
		out.Write(raw)
		out.WriteByte('\n')
		out.Flush()
	}

	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			fmt.Fprintf(os.Stderr, "[probe mcp] 无效 JSON：%v\n", err)
			continue
		}
		notification := len(req.ID) == 0
		switch req.Method {
		case "initialize":
			write(rpcResponse{ID: req.ID, Result: map[string]any{
				"protocolVersion": "2025-06-18",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "desktop-probe", "version": "0.1.0"},
				"instructions":    "experimental desktop probe: UIA tree/find, SendInput, GDI screenshot. Not for production use.",
			}})
		case "notifications/initialized":
			// notification: no response
		case "ping":
			if !notification {
				write(rpcResponse{ID: req.ID, Result: map[string]any{}})
			}
		case "tools/list":
			write(rpcResponse{ID: req.ID, Result: map[string]any{"tools": probeTools}})
		case "tools/call":
			if notification {
				continue
			}
			var params struct {
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
			}
			if err := json.Unmarshal(req.Params, &params); err != nil {
				write(rpcResponse{ID: req.ID, Error: &rpcError{Code: -32602, Message: "tools/call 参数无效"}})
				continue
			}
			result := srv.call(params.Name, params.Arguments)
			write(rpcResponse{ID: req.ID, Result: result})
		default:
			if notification {
				continue
			}
			write(rpcResponse{ID: req.ID, Error: &rpcError{Code: -32601, Message: "unknown method: " + req.Method}})
		}
	}
	if err := in.Err(); err != nil {
		return err
	}
	return nil
}

func (s *probeServer) call(name string, raw json.RawMessage) callResult {
	args := map[string]any{}
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &args); err != nil {
			return errResult("参数不是 JSON 对象：" + err.Error())
		}
	}
	switch name {
	case "Snapshot":
		return s.toolSnapshot(args)
	case "Find":
		return s.toolFind(args)
	case "Click":
		return s.toolClick(args)
	case "Type":
		return s.toolType(args)
	case "Scroll":
		return s.toolScroll(args)
	case "Screenshot":
		return s.toolScreenshot(args)
	case "ListWindows":
		return toolListWindows()
	default:
		return errResult("未知工具：" + name)
	}
}

func (s *probeServer) toolSnapshot(args map[string]any) callResult {
	c, err := s.client()
	if err != nil {
		return errResult("UIA 初始化失败：" + err.Error())
	}
	win, err := resolveWindow(strArg(args, "window"))
	if err != nil {
		return errResult(err.Error())
	}
	opts := walkOpts{
		MaxDepth: intArg(args, "depth"),
		MaxNodes: intArg(args, "max_nodes"),
		Actions:  boolArg(args, "include_actions"),
	}
	snap, err := c.snapshot(win.HWND, opts, boolArg(args, "include_offscreen"))
	if err != nil {
		return errResult("Snapshot 失败：" + err.Error())
	}
	return textResult(formatSnapshot(snap, win.Title))
}

func (s *probeServer) toolFind(args map[string]any) callResult {
	c, err := s.client()
	if err != nil {
		return errResult("UIA 初始化失败：" + err.Error())
	}
	win, err := resolveWindow(strArg(args, "window"))
	if err != nil {
		return errResult(err.Error())
	}
	nameArg := strings.TrimSpace(strArg(args, "name"))
	if nameArg == "" {
		return errResult("name 不能为空")
	}
	f := findOpts{Name: nameArg, Exact: boolArg(args, "exact"), Role: strings.TrimSpace(strArg(args, "role"))}
	action := strings.ToLower(strings.TrimSpace(strArg(args, "action")))
	if action == "" {
		action = "list"
	}
	opts := walkOpts{}
	if action == "list" {
		matches, _, err := c.find(win.HWND, opts, f)
		if err != nil {
			return errResult("Find 失败：" + err.Error())
		}
		return textResult(formatMatches(matches))
	}
	if action == "click" {
		matches, _, err := c.find(win.HWND, opts, f)
		if err != nil {
			return errResult("Find 失败：" + err.Error())
		}
		if len(matches) == 0 {
			return errResult("没有匹配 " + nameArg + " 的元素")
		}
		if len(matches) > 1 {
			return errResult("匹配 " + nameArg + " 的元素不唯一（" + fmt.Sprint(len(matches)) + " 个）：\n" + formatMatches(matches))
		}
		x, y := matches[0].Rect.Center()
		if err := mouseClick(x, y, "left"); err != nil {
			return errResult("点击失败：" + err.Error())
		}
		return textResult("已点击 " + formatNode(matches[0]) + "（坐标 " + fmt.Sprint(x) + "," + fmt.Sprint(y) + "）")
	}
	target, err := c.actByFind(win.HWND, opts, f, action, strArg(args, "value"))
	if err != nil {
		return errResult(err.Error())
	}
	return textResult("已执行 " + action + "：" + formatNode(target))
}

func (s *probeServer) toolClick(args map[string]any) callResult {
	x, y := int32(intArg(args, "x")), int32(intArg(args, "y"))
	button := strings.ToLower(strings.TrimSpace(strArg(args, "button")))
	if button == "" {
		button = "left"
	}
	if err := mouseClick(x, y, button); err != nil {
		return errResult("点击失败：" + err.Error())
	}
	return textResult(fmt.Sprintf("已点击 (%d,%d) %s", x, y, button))
}

func (s *probeServer) toolType(args map[string]any) callResult {
	text := strArg(args, "text")
	if text == "" {
		return errResult("text 不能为空")
	}
	if err := typeText(text); err != nil {
		return errResult("输入失败：" + err.Error())
	}
	return textResult("已输入 " + fmt.Sprint(len(text)) + " 个字符")
}

func (s *probeServer) toolScroll(args map[string]any) callResult {
	notches := intArg(args, "notches")
	if notches == 0 {
		notches = -3
	}
	if err := mouseScroll(int32(intArg(args, "x")), int32(intArg(args, "y")), notches); err != nil {
		return errResult("滚动失败：" + err.Error())
	}
	return textResult(fmt.Sprintf("已滚动 %d 格", notches))
}

func (s *probeServer) toolScreenshot(args map[string]any) callResult {
	var img *image.RGBA
	var err error
	window := strings.TrimSpace(strArg(args, "window"))
	if window != "" {
		win, werr := resolveWindow(window)
		if werr != nil {
			return errResult(werr.Error())
		}
		img, err = captureWindow(win.HWND)
	} else {
		img, err = captureScreen()
	}
	if err != nil {
		return errResult("截图失败：" + err.Error())
	}
	savePath := strings.TrimSpace(strArg(args, "save_path"))
	if savePath != "" {
		if err := savePNG(img, savePath); err != nil {
			return errResult("保存失败：" + err.Error())
		}
		return textResult("截图已保存：" + savePath)
	}
	data, err := pngBytes(img)
	if err != nil {
		return errResult("PNG 编码失败：" + err.Error())
	}
	b64 := base64.StdEncoding.EncodeToString(data)
	return callResult{Content: []contentItem{
		{Type: "text", Text: fmt.Sprintf("screenshot %dx%d", img.Bounds().Dx(), img.Bounds().Dy())},
		{Type: "image", MimeType: "image/png", Data: b64},
	}}
}

func toolListWindows() callResult {
	var b strings.Builder
	for i, w := range listWindows() {
		fmt.Fprintf(&b, "[%d] hwnd=0x%x pid=%d rect=(%d,%d,%d,%d) %q\n",
			i, w.HWND, w.PID, w.Rect.Left, w.Rect.Top, w.Rect.width(), w.Rect.height(), w.Title)
	}
	return textResult(strings.TrimRight(b.String(), "\n"))
}

func textResult(text string) callResult {
	return callResult{Content: []contentItem{{Type: "text", Text: text}}}
}

func errResult(text string) callResult {
	return callResult{Content: []contentItem{{Type: "text", Text: text}}, IsError: true}
}

func strArg(args map[string]any, key string) string {
	v, _ := args[key].(string)
	return v
}

func intArg(args map[string]any, key string) int {
	switch v := args[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case json.Number:
		n, _ := v.Int64()
		return int(n)
	}
	return 0
}

func boolArg(args map[string]any, key string) bool {
	v, _ := args[key].(bool)
	return v
}
