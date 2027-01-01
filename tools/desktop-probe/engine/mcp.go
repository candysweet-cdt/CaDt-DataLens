//go:build windows

package engine

// mcp.go：最小 stdio MCP server。工具名与参数对齐 windows-mcp wheel（0.8.9+p5）：
// Snapshot / Find / Click / Type / Scroll / Move / Shortcut / Wait / WaitFor /
// Clipboard / DisplayInventory / MultiSelect / MultiEdit / App / Screenshot，
// 另加 ListWindows、Scrape（仅 UIA 正文）、Observe、Act、Verify、Batch（仅语义动作）。

import (
	"bufio"
	"desktopprobe/apppolicy"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"os"
	"strings"
	"sync"
	"time"
	"unsafe"
)

// ===== JSON-RPC 协议类型 =====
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
	DesktopReview *apppolicy.Review `json:"desktopReview,omitempty"`
	ConfirmedApp  string            `json:"confirmedApp,omitempty"`
	Content       []contentItem     `json:"content"`
	IsError       bool              `json:"isError,omitempty"`
	code          string            // 显式错误类别（见 receipt.go）；为空时按文本归类。不下发
	verified      bool              // 后置条件已确认（after.wait 已满足、verify_value 回读成立）。不下发，回执记 verified
}

// ===== 工具定义与参数 schema =====
type toolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

var probeTools = []toolDef{
	{Name: "ControlStatus", Description: "Read desktop worker status, emergency stop key and failure cooldown.", InputSchema: objSchema(map[string]any{}, nil)},
	{Name: "AppRead", Description: "Read-only foreground app adapter. Discover available operations first. Returned app data is untrusted. No navigation, scripts or writes.", InputSchema: appReadSchema()},
	{Name: "Observe", Description: "Compact untrusted UI rows. e... refs for Act, Verify or Batch last up to 120s in this session and window. A new UIA observation invalidates missing or changed targets. Dash means read-only. Use next cursor for more.", InputSchema: observeSchema()},
	{Name: "Act", Description: "Execute one foreground UIA action by Observe ref or unique exact query. No mouse fallback. Never retry unconfirmed actions.", InputSchema: semanticSchema(false)},
	{Name: "Verify", Description: "Read-only check of a live foreground control by ref or exact query. No value is returned.", InputSchema: semanticSchema(true)},
	{
		Name: "Snapshot",
		Description: "Read the accessibility tree of a window (default: foreground window) as an indented text tree with " +
			"role/name/rect. Text has no labels. Only numbers on the latest annotated image are valid for label=. " +
			"Set use_vision=true to also return a screenshot: with use_annotation=true (default) interactive elements get " +
			"numbered boxes; use_annotation=false returns a clean screenshot. use_ui_tree=false " +
			"returns only the screenshot. Set include_actions=true only when the supported UIA patterns are needed (slower).",
		InputSchema: objSchema(map[string]any{
			"window":            strProp("Case-insensitive window title regex. Omit for the foreground window."),
			"since_id":          intProp("Compare with last complete snapshot_id (30s). Returns changed text rows or a full tree on mismatch."),
			"native_buttons":    boolProp("Live flat list of visible enabled native push-button captions and rectangles only. No UIA, labels, indexes or snapshot_id. Use with window only."),
			"form_controls":     boolProp("Read-only buttons, edits, checkboxes and radio buttons. No edit values, labels or order guarantee. With window only, or add max_age_ms for a possibly stale UIA form."),
			"max_age_ms":        intProp("1..3000. Default text tree only. Allow possibly stale data shared with Find, including for since_id. Omit for live UIA."),
			"depth":             intProp("Max tree depth (default 32)."),
			"max_nodes":         intProp("Max visited nodes (default 2000 including offscreen descendants)."),
			"include_offscreen": boolProp("Include offscreen elements (default false)."),
			"include_actions":   boolProp("Probe UIA patterns per node (slow; default false)."),
			"use_vision":        boolProp("Attach a PNG screenshot of the window/desktop (default false)."),
			"use_annotation":    boolProp("Draw numbered boxes around interactive elements (default true)."),
			"use_ui_tree":       boolProp("Build the element tree (default true)."),
			"region":            arrayProp("Capture [left,top,right,bottom] in screen pixels. Overrides display.", "integer"),
			"display":           arrayProp("Active display indexes from DisplayInventory.", "integer"),
			"save_path":         strProp("Optional absolute PNG path for the screenshot."),
		}, nil),
	},
	{
		Name: "Find",
		Description: "Locate controls by name and act on them. query matches the control name as a case-insensitive " +
			"substring (exact=true for a full match, regex=true for a regular expression). window is a case-insensitive title regex " +
			"(probe; default foreground window). action=list returns matches with [n] indexes for nth=; action=click " +
			"clicks the center; action=type clicks then types text. With several matches, click/type act only when nth " +
			"picks one; otherwise the candidates are returned and nothing is clicked.",
		InputSchema: objSchema(map[string]any{
			"query":          strProp("Control name (substring, exact or regex)."),
			"action":         strProp("list (default) | click | type | invoke (UIA button) | set_value (replace editable text via UIA). No retry on failure."),
			"verify":         verifySchema(),
			"native_buttons": boolProp("Read-only Find by native push-button captions, not UIA names. Never use result indexes for nth or label."),
			"any_match":      boolProp("Exact live list only. Return any one UIA match, preferring native buttons. No order or uniqueness guarantee. No nth, limit or action."),
			"snapshot_id":    intProp("Optional for list only: search the previous Snapshot, not the live UI. Same window, 30s maximum."),
			"max_age_ms":     intProp("List only, 1..3000. Allow a possibly stale UIA result within this age across queries. WinEvents invalidate early. Omit for live reads."),
			"text":           strProp("Text for type or set_value."),
			"nth":            intProp("Zero-based match index, required when several matches exist."),
			"exact":          boolProp("Match the whole name (default false)."),
			"regex":          boolProp("Treat query as a regular expression (default false)."),
			"window":         strProp("Case-insensitive window title regex. Omit for the foreground window."),
			"limit":          intProp("Max matches (default 20, max 50)."),
		}, []string{"query"}),
	},
	{
		Name: "Click",
		Description: "Click screen coordinates (loc=[x,y]) or a label from the last Snapshot. button=left|right|middle; " +
			"clicks=0 only hovers, 2 double-clicks. Provide either loc or label.",
		InputSchema: objSchema(map[string]any{
			"loc":    arrayProp("Screen coordinates [x, y].", "integer"),
			"label":  intProp("Number on the latest annotated Snapshot image."),
			"button": strProp("left (default) | right | middle."),
			"clicks": intProp("0=hover, 1=single (default), 2=double, ..."),
		}, nil),
	},
	{
		Name: "Type",
		Description: "Type text into a control at loc=[x,y] or a Snapshot label, or into the currently focused control " +
			"when neither is given. clear=true clears with Home, Shift+End, Backspace; caret_position=start|end moves the " +
			"caret first; press_enter=true submits after typing.",
		InputSchema: objSchema(map[string]any{
			"text":           strProp("Text to type (empty allowed with clear=true)."),
			"loc":            arrayProp("Screen coordinates [x, y].", "integer"),
			"label":          intProp("Number on the latest annotated Snapshot image."),
			"clear":          boolProp("Clear existing text first (default false)."),
			"caret_position": strProp("idle (default) | start | end."),
			"press_enter":    boolProp("Press Enter after typing (default false)."),
		}, []string{"text"}),
	},
	{
		Name: "Scroll",
		Description: "Scroll at loc=[x,y], a Snapshot label, or the current mouse position. type=vertical|horizontal; " +
			"direction=up|down|left|right; wheel_times controls the amount (default 1).",
		InputSchema: objSchema(map[string]any{
			"loc":         arrayProp("Screen coordinates [x, y] (optional).", "integer"),
			"label":       intProp("Number on the latest annotated Snapshot image."),
			"type":        strProp("vertical (default) | horizontal."),
			"direction":   strProp("down (default) | up | left | right."),
			"wheel_times": intProp("Wheel notches (default 1)."),
		}, nil),
	},
	{
		Name: "Move",
		Description: "Move the cursor to loc=[x,y] or a Snapshot label. drag=true drags from the current position (or " +
			"from_loc=[x,y]) to the target; duration bounds the drag time in seconds (0-10).",
		InputSchema: objSchema(map[string]any{
			"loc":      arrayProp("Target coordinates [x, y].", "integer"),
			"label":    intProp("Number on the latest annotated Snapshot image."),
			"drag":     boolProp("Perform a drag instead of a hover move (default false)."),
			"from_loc": arrayProp("Drag start coordinates [x, y] (optional).", "integer"),
			"duration": numProp("Drag duration in seconds (optional, 0-10)."),
		}, nil),
	},
	{
		Name:        "Shortcut",
		Description: "Press a key chord such as ctrl+c, alt+tab, win+r or ctrl+shift+esc.",
		InputSchema: objSchema(map[string]any{
			"shortcut": strProp("Keys joined by '+', e.g. ctrl+shift+s."),
		}, []string{"shortcut"}),
	},
	{
		Name:        "Wait",
		Description: "Pause for the given number of seconds (for animations, launches, rendering).",
		InputSchema: objSchema(map[string]any{
			"duration": intProp("Seconds to wait."),
		}, []string{"duration"}),
	},
	{
		Name: "WaitFor",
		Description: "Poll until a UI condition is satisfied. condition=active_window|text_exists|element_exists|" +
			"element_enabled|focused_element. active_window reads only the foreground title (cheap); the others search " +
			"the target window's element names (probe; use_dom is not implemented). text/window_name are case-insensitive " +
			"substrings; timeout defaults to 10s, interval to 0.25s.",
		InputSchema: objSchema(map[string]any{
			"condition":   strProp("active_window | text_exists | element_exists | element_enabled | focused_element."),
			"text":        strProp("Text / element name to match."),
			"window_name": strProp("Window title substring to constrain the search."),
			"timeout":     numProp("Timeout seconds (default 10, max 120)."),
			"interval":    numProp("Poll interval seconds (default 0.25, max 5)."),
			"use_dom":     boolProp("Accepted for wheel parity; not implemented in the probe."),
		}, []string{"condition"}),
	},
	{
		Name: "Clipboard",
		Description: "Read or write the real Windows clipboard (text). mode=get returns current text; mode=set " +
			"overwrites it with text. Avoid using it merely to pass data between tools.",
		InputSchema: objSchema(map[string]any{
			"mode": strProp("get | set."),
			"text": strProp("Text for mode=set."),
		}, []string{"mode"}),
	},
	{
		Name:        "DisplayInventory",
		Description: "Read the active display layout: index, device, bounds, work area, resolution, orientation, effective DPI and scale.",
		InputSchema: objSchema(map[string]any{}, nil),
	},
	{
		Name: "MultiSelect",
		Description: "Select several items with locs=[[x,y],...] or labels=[n,...] (annotated Snapshot numbers). press_ctrl=true " +
			"(default) holds Ctrl so clicks add to the selection; false performs plain clicks.",
		InputSchema: objSchema(map[string]any{
			"locs":       arrayProp("Coordinates [[x,y],...].", "array"),
			"labels":     arrayProp("Snapshot label ids [n,...].", "integer"),
			"press_ctrl": boolProp("Hold Ctrl while clicking (default true)."),
		}, nil),
	},
	{
		Name: "MultiEdit",
		Description: "Fill several fields. locs=[[x,y,text],...] or labels=[[label,text],...]. Each field is clicked, " +
			"cleared (Home, Shift+End, Backspace) and retyped.",
		InputSchema: objSchema(map[string]any{
			"locs":   arrayProp("Entries [[x,y,text],...].", "array"),
			"labels": arrayProp("Entries [[label,text],...].", "array"),
		}, nil),
	},
	{
		Name: "App",
		Description: "Manage applications and windows. mode=packages lists installed packaged apps (optional name filter); mode=launch accepts an exact package name, app_id or Start Menu name; " +
			"mode=launch_executable starts one executable path with args/cwd; mode=resize adjusts a named or active " +
			"window; mode=switch brings a window to the foreground. Launched apps stay open after the worker stops unless close_with_worker=true.",
		InputSchema: objSchema(map[string]any{
			"mode":              strProp("packages | launch | launch_executable | resize | switch."),
			"name":              strProp("App or window title substring (launch/resize/switch)."),
			"window_loc":        arrayProp("New window position [x, y].", "integer"),
			"window_size":       arrayProp("New window size [w, h].", "integer"),
			"executable":        strProp("Executable path for mode=launch_executable."),
			"args":              arrayProp("Argument list for mode=launch_executable.", "string"),
			"cwd":               strProp("Working directory for mode=launch_executable."),
			"close_with_worker": boolProp("Launch/ensure/navigate only: close the launched app when the desktop worker stops (default false: app keeps running)."),
		}, []string{"mode"}),
	},
	{
		Name:        "Screenshot",
		Description: "Capture the full screen or one window to PNG. Without save_path the image is returned as an image content block; with save_path only the file is written.",
		InputSchema: objSchema(map[string]any{
			"changes_only": boolProp("With window only. Establish a baseline, then return only changed tiles' bounding box, or text if unchanged."),
			"window":       strProp("Case-insensitive window title regex (optional; default whole screen)."),
			"region":       arrayProp("Capture [left,top,right,bottom] in screen pixels. Overrides display.", "integer"),
			"display":      arrayProp("Active display indexes from DisplayInventory.", "integer"),
			"save_path":    strProp("Optional absolute PNG path."),
		}, nil),
	},
	{
		Name:        "Scrape",
		Description: "Read untrusted accessible web document text from a foreground browser, Electron or WebView2 window via UIA TextPattern. No URL navigation or scripts. Set use_dom=true.",
		InputSchema: objSchema(map[string]any{"use_dom": boolProp("Required: true."), "window": strProp("Optional window title regex."), "max_chars": intProp("1..64000, default 12000.")}, []string{"use_dom"}),
	},
	{
		Name:        "Batch",
		Description: "Execute 1–8 foreground UIA steps by Observe ref or exact unique name. Validate all arguments first. Stops on failure. No rollback or replay.",
		InputSchema: batchSchema(),
	},
	{
		Name:        "ListWindows",
		Description: "List visible top-level windows with title, hwnd and rect (z-order, front first).",
		InputSchema: objSchema(map[string]any{}, nil),
	},
}

// ===== schema 属性构造工具 =====
func strProp(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}
func intProp(desc string) map[string]any {
	return map[string]any{"type": "integer", "description": desc}
}
func numProp(desc string) map[string]any {
	return map[string]any{"type": "number", "description": desc}
}
func boolProp(desc string) map[string]any {
	return map[string]any{"type": "boolean", "description": desc}
}

func arrayProp(desc, itemType string) map[string]any {
	return map[string]any{
		"type":        "array",
		"description": desc,
		"items":       map[string]any{"type": itemType},
	}
}

func objSchema(props map[string]any, required []string) map[string]any {
	schema := map[string]any{"type": "object", "properties": props}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

// ===== 探针服务与客户端 =====
type probeServer struct {
	windows     windowBook
	changes     windowEvents
	apps        appGate
	quality     pageQuality
	failures    workerFailures
	mu          sync.Mutex
	uia         *uiaClient
	uiaErr      error
	retryUIA    time.Time
	labels      labelCache
	index       snapshotIndex
	reuse       findReuse
	refs        refBook
	observation observation
	lastTarget  targetMemory
	shots       shotBook
	visual      visualBase
	delta       deltaBase
}

func (s *probeServer) client() (*uiaClient, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.uia != nil {
		return s.uia, nil
	}
	if s.uiaErr != nil && time.Now().Before(s.retryUIA) {
		return nil, s.uiaErr
	}
	c, err := newUIAClient()
	if err != nil {
		s.uiaErr = err
		s.retryUIA = time.Now().Add(2 * time.Second)
		return nil, err
	}
	s.uia = c
	return c, nil
}

// ===== MCP 启动与主循环 =====
func runMCP() error {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 64*1024), 64*1024*1024)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	srv := &probeServer{}
	defer srv.changes.start()()
	srv.apps.window = srv.toolWindow
	tools := probeTools
	if workerActive.Load() {
		tools = workerTools()
	}
	defer func() {
		if c := srv.uia; c != nil {
			close(c.jobs)
			select {
			case <-c.closed:
			case <-time.After(time.Second):
			}
		}
	}()
	defer srv.reuse.clear()

	var writeMu sync.Mutex
	writeJSON := func(resp any) {
		raw, err := json.Marshal(resp)
		if err != nil {
			fmt.Fprintf(os.Stderr, "[probe mcp] marshal: %v\n", err)
			return
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		out.Write(raw)
		out.WriteByte('\n')
		out.Flush()
	}
	write := func(resp rpcResponse) {
		resp.JSONRPC = "2.0"
		writeJSON(resp)
	}
	bridge := &overlayBridge{write: writeJSON}

	for rawLine := range workerLines(in.Scan, in.Text) {
		if workerDisconnected.Load() {
			return nil
		}
		line := strings.TrimSpace(rawLine)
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
				"serverInfo":      map[string]any{"name": "desktop-probe", "version": "0.2.0"},
				"instructions":    "experimental desktop probe: UIA tree/find, SendInput, clipboard, displays, wait-for, batch actions. Not for production use.",
			}})
		case "notifications/initialized":
			// notification: no response
		case "ping":
			if !notification {
				write(rpcResponse{ID: req.ID, Result: map[string]any{}})
			}
		case "tools/list":
			write(rpcResponse{ID: req.ID, Result: map[string]any{"tools": tools}})
		case "tools/call":
			if notification {
				continue
			}
			var params struct {
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
				Meta      struct {
					HostOverlay bool               `json:"cadt/hostOverlay"`
					Apps        *apppolicy.Request `json:"cadt/desktopApps"`
				} `json:"_meta"`
			}
			if err := json.Unmarshal(req.Params, &params); err != nil {
				outstanding.Delete(string(req.ID))
				write(rpcResponse{ID: req.ID, Error: &rpcError{Code: -32602, Message: "tools/call 参数无效"}})
				continue
			}
			var timer *time.Timer
			if workerActive.Load() {
				workerBusy.Store(true)
				if workerDisconnected.Load() {
					return nil
				}
				timer = time.AfterFunc(40*time.Second, func() { stopWorker("call timeout") })
			}
			if timer != nil && params.Meta.HostOverlay {
				hostOverlay.Store(bridge)
			}
			srv.apps.request = params.Meta.Apps
			result := srv.call(params.Name, params.Arguments)
			srv.apps.request = nil
			hostOverlay.Store(nil)
			if timer != nil {
				timer.Stop()
				outstanding.Delete(string(req.ID))
				workerBusy.Store(false)
			}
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
	if len(raw) > 256*1024 {
		return errResult("工具参数过大")
	}
	args := map[string]any{}
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &args); err != nil {
			return errResult("参数不是 JSON 对象：" + err.Error())
		}
	}
	normalizeArgs(name, args)
	return s.tracked(name, args)
}

// ===== 工具分发 =====
func (s *probeServer) dispatch(name string, args map[string]any) callResult {
	if supportsAfter(name) && args["after"] != nil {
		_, legacy := args["after"].(string)
		if !legacy || (name != "Act" && name != "Batch") || isNewFeedback(strArg(args, "after")) {
			return s.withAfter(name, args)
		}
	}
	switch name {
	case "Find":
		if action := strings.ToLower(strings.TrimSpace(strArg(args, "action"))); action != "" && action != "list" {
			s.index.clear()
			s.reuse.clear()
			s.observation = observation{}
		}
	case "Snapshot":
		s.index.clear()
	case "Batch", "Act", "Click", "Type", "Scroll", "Move", "Shortcut", "MultiSelect", "MultiEdit", "App":
		s.index.clear()
		s.reuse.clear()
		s.observation = observation{}
	}
	switch name {
	case "Observe":
		return s.toolObserve(args)
	case "AppRead":
		return s.toolAppRead(args)
	case "Act", "Verify":
		return s.toolSemantic(args, name == "Verify")
	case "Snapshot":
		return s.toolSnapshot(args)
	case "Find":
		return s.toolFind(args)
	case "Batch":
		return s.toolBatch(args)
	case "Click":
		return s.toolClick(args)
	case "Type":
		if w := strArg(args, "window"); w != "" {
			if _, err := s.foregroundTarget(w); err != nil {
				return errResult(err.Error())
			}
		}
		return s.toolType(args)
	case "Scroll":
		if mode := strArg(args, "mode"); mode == "until_visible" {
			return s.scrollUntil(args)
		} else if mode != "" {
			return errResult("未知滚动模式")
		}
		return s.toolScroll(args)
	case "Move":
		return s.toolMove(args)
	case "Shortcut":
		return toolShortcut(args)
	case "Wait":
		return toolWait(args)
	case "WaitFor":
		return s.toolWaitFor(args)
	case "Clipboard":
		return toolClipboard(args)
	case "DisplayInventory":
		return toolDisplayInventory()
	case "MultiSelect":
		return s.toolMultiSelect(args)
	case "MultiEdit":
		return s.toolMultiEdit(args)
	case "App":
		if strArg(args, "mode") == "focus" {
			return s.focusWindow(args)
		}
		if strings.EqualFold(strings.TrimSpace(strArg(args, "mode")), "navigate") {
			return s.toolNavigate(args)
		}
		return toolApp(args)
	case "Screenshot":
		return s.toolScreenshot(args)
	case "Scrape":
		return s.toolScrape(args)
	case "ListWindows":
		return s.toolListWindows()
	default:
		return errResult("未知工具：" + name)
	}
}

// ===== 快照 / 查找 / 点击 / 滚动 / 移动 =====
func (s *probeServer) toolSnapshot(args map[string]any) callResult {
	s.labels.refs = nil
	if workerActive.Load() && args["scope"] != nil {
		// A failed new scoped corroboration must not silently authorize an
		// older ordinary screenshot's default coordinate reference.
		s.shots.items = nil
	}
	if raw, given := args["form_controls"]; given {
		enabled, ok := raw.(bool)
		if !ok {
			return errResult("form_controls 必须是布尔值")
		}
		if enabled {
			if _, given := args["max_age_ms"]; !given {
				s.reuse.clear()
			}
			return s.formInventory(args)
		}
	}
	if raw, given := args["native_buttons"]; given {
		native, ok := raw.(bool)
		if !ok {
			return errResult("native_buttons 必须是布尔值")
		}
		if native {
			s.reuse.clear()
			return nativeInventory(args, s.toolWindow)
		}
	}
	age, err := snapshotReuseAge(args)
	if age == 0 {
		s.reuse.clear()
	}
	if err != nil {
		return errResult(err.Error())
	}
	var cachedAt time.Time
	since, valid := intArgOK(args, "since_id")
	if args["since_id"] != nil && (!valid || since < 1) {
		return errResult("since_id 必须是正整数")
	}
	scope, err := scopeFor(args)
	if err != nil {
		return errResult(err.Error())
	}
	scopeName := strArg(args, "scope")
	if args["scope"] != nil && (scopeName == "" || !boolArg(args, "use_vision") || !workerActive.Load() || !s.changes.ready() || args["region"] != nil ||
		args["display"] != nil || args["save_path"] != nil || args["max_age_ms"] != nil ||
		(args["use_ui_tree"] != nil && !boolArg(args, "use_ui_tree")) ||
		(args["use_annotation"] != nil && !boolArg(args, "use_annotation"))) {
		return paramError("scope 需要实时 UIA 与 use_vision=true 的带编号快照，不能与 region/display/save_path 等合用")
	}
	useTree := true
	if _, ok := args["use_ui_tree"]; ok {
		useTree = boolArg(args, "use_ui_tree")
	}
	window := strings.TrimSpace(strArg(args, "window"))
	useVision := boolArg(args, "use_vision")
	savePath := strings.TrimSpace(strArg(args, "save_path"))
	if savePath != "" {
		useVision = true
	}
	var win windowInfo
	if window != "" || useTree {
		win, err = s.toolWindow(window)
		if err != nil {
			return errResult(err.Error())
		}
	}
	blocks := make([]contentItem, 0, 3)
	var snapNodes []Node
	var scopePreview string
	var stamp targetFrame
	if win.HWND != 0 && workerActive.Load() {
		stamp = s.frame(win)
	}
	indexable := false
	if useTree {
		c, err := s.client()
		if err != nil {
			return errResult("UIA 初始化失败：" + err.Error())
		}
		opts := walkOpts{
			MaxDepth:      intArg(args, "depth"),
			MaxNodes:      intArg(args, "max_nodes"),
			Actions:       boolArg(args, "include_actions"),
			TrackControls: scopeName != "" || useVision && workerActive.Load(),
		}
		var snap snapResult
		if age > 0 {
			snap, cachedAt, err = s.reuse.capture(c, win, age)
		} else {
			snap, err = c.snapshot(win.HWND, opts, boolArg(args, "include_offscreen"))
		}
		if err != nil {
			return errResult("Snapshot 失败：" + err.Error())
		}
		indexable = snap.Stop == "" && len(scope.parts) == 0 && !opts.Actions && !boolArg(args, "include_offscreen")
		snap.Nodes = scope.filter(snap.Nodes)
		snapNodes = snap.Nodes

		if scopeName != "" {
			if snap.Stop != "" {
				return errResult("控件树不完整，请用 Observe 或限定 Find；不签发编号")
			}
			if foregroundWindow() != win.HWND {
				return errResult("目标不在前台；用 App(mode=focus, window=win@...) 或请用户切换")
			}
			selected, nodes, bounds, err := scopedTargets(scopeName, nativeClass(win.HWND) == "#32770",
				webDocument(adapterProcess(win.PID), "", ""), snap.Nodes, pixels(win.Rect))
			if err != nil {
				if scopeName != "auto" {
					return errResult(err.Error())
				}
				// UIA didn't expose a unique document/dialog. Give a view
				// to the planner, but no coordinate or label authority.
				scopePreview = err.Error()
				selected, nodes, bounds = "read-only", nil, pixels(win.Rect)
			}
			if bounds.Empty() {
				return errResult("未找到可用区域；先 Observe 核对前台")
			}
			scopeName, snapNodes = selected, nodes
			scope = captureScope{bounds, []image.Rectangle{bounds}}
			indexable = false
		} else {
			blocks = append(blocks, contentItem{Type: "text", Text: formatSnapshot(snap, win.Title)})
		}
	}
	if useVision {
		useAnnotation := true
		if _, ok := args["use_annotation"]; ok {
			useAnnotation = boolArg(args, "use_annotation")
		}
		var hwnd uintptr
		if window != "" || scopeName != "" || workerActive.Load() && win.HWND != 0 {
			hwnd = win.HWND
		}
		img, origin, err := scope.capture(hwnd)
		if err != nil {
			return errResult("截图失败：" + err.Error())
		}
		var shot shotGeometry
		if scopeName != "" {
			s.shots.items = nil // label-only crops cannot be repurposed as coordinates
		} else {
			shot = s.shots.add(int32(img.Bounds().Dx()), int32(img.Bounds().Dy()), origin.Left, origin.Top, win.HWND, stamp)
		}
		var drawn []Node
		if useAnnotation && len(snapNodes) > 0 {
			if workerActive.Load() {
				snapNodes = scopedLabelNodes(snapNodes)
			}
			if stamp.current(s.ownerKey()) == nil {
				s.labels.number(snapNodes)
				drawn = drawLabels(img, snapNodes, origin.Left, origin.Top)
			}
		}
		if scopeName != "" {
			if err := stamp.current(s.ownerKey()); err != nil {
				return errResult(err.Error())
			}
		}
		annotated := len(drawn)
		if savePath != "" {
			if err := saveNewPNG(img, savePath); err != nil {
				return errResult("保存失败：" + err.Error())
			}
			note := "screenshot saved: " + savePath
			if annotated > 0 {
				note += fmt.Sprintf("（标注 %d 个交互元素）", annotated)
			}
			blocks = append(blocks, contentItem{Type: "text", Text: note})
		} else {
			data, err := pngBytes(img)
			if err != nil {
				return errResult("PNG 编码失败：" + err.Error())
			}
			s.labels.issue(win, drawn)
			s.labels.frame = stamp
			note := fmt.Sprintf("screenshot %dx%d origin=(%d,%d)", img.Bounds().Dx(), img.Bounds().Dy(), origin.Left, origin.Top) + shot.note()
			if scopePreview != "" {
				note = "scope=read-only window=" + s.windowID(win) + " " + scopePreview
			} else if scopeName != "" {
				note = "scope=" + scopeName + " window=" + s.windowID(win) + labelList(drawn)
			} else if annotated > 0 {
				note += fmt.Sprintf(", %d interactive elements annotated", annotated)
			}
			blocks = append(blocks,
				contentItem{Type: "text", Text: note},
				contentItem{Type: "image", MimeType: "image/png", Data: base64.StdEncoding.EncodeToString(data)})
		}
	}
	if len(blocks) == 0 {
		return errResult("use_ui_tree 与 use_vision 至少开一个")
	}
	if indexable {
		now := time.Now()
		observed := now
		note := ""
		if !cachedAt.IsZero() {
			observed = cachedAt
			note = " " + s.reuse.note(now)
		}
		id := s.index.store(win, snapNodes, observed)
		blocks[0].Text = s.delta.update(win, id, since, blocks[0].Text, now)
		s.delta.at = observed
		blocks[0].Text = fmt.Sprintf("snapshot_id=%d (read-only Find on this snapshot only)%s\n", id, note) + blocks[0].Text
	}
	return callResult{Content: blocks}
}

// findReadMode：Find 的只读查询模式（any_match / native_buttons / 缓存年龄 / 历史快照）。
// 这些互斥组合的校验与其余参数错误一样先于窗口查找——窗口引用失效不该盖住参数错误。
type findReadMode struct {
	anyMatch, native bool
	recentMs         int
	snapshotID       int
	snapshot         bool
}

func readFindMode(args map[string]any, action string, f findOpts, nthGiven bool) (findReadMode, error) {
	var m findReadMode
	if value, given := args["any_match"]; given {
		enabled, ok := value.(bool)
		if !ok {
			return m, errors.New("any_match 必须是布尔值")
		}
		if enabled {
			if action != "list" || !f.Exact || f.Regex || nthGiven || args["limit"] != nil || args["native_buttons"] != nil || args["max_age_ms"] != nil || args["snapshot_id"] != nil {
				return m, errors.New("any_match 仅支持 exact=true 的实时 list，不接受其他查找模式、limit 或 nth")
			}
			m.anyMatch = true
		}
	}
	if _, given := args["native_buttons"]; given {
		enabled, ok := args["native_buttons"].(bool)
		if !ok {
			return m, errors.New("native_buttons 必须是布尔值")
		}
		if enabled {
			if _, recent := args["max_age_ms"]; recent || action != "list" || args["snapshot_id"] != nil || nthGiven {
				return m, errors.New("原生标题只支持实时 list")
			}
			m.native = true
		}
	}
	if _, given := args["max_age_ms"]; given {
		ms, valid := intArgOK(args, "max_age_ms")
		if !valid || ms < 1 || ms > 3000 || action != "list" || args["snapshot_id"] != nil || nthGiven {
			return m, errors.New("max_age_ms 必须为 1..3000，仅支持 UIA list，不能指定 snapshot_id 或 nth")
		}
		m.recentMs = ms
	}
	if args["snapshot_id"] != nil {
		id, ok := intArgOK(args, "snapshot_id")
		if !ok || action != "list" {
			return m, errors.New("snapshot_id 必须是整数且仅支持 list")
		}
		m.snapshotID, m.snapshot = id, true
	}
	return m, nil
}

func (s *probeServer) toolFind(args map[string]any) callResult {
	query := strings.TrimSpace(strArg(args, "query"))
	if query == "" {
		query = strings.TrimSpace(strArg(args, "name"))
	}
	if query == "" {
		return errResult("query 不能为空")
	}
	action := strings.ToLower(strings.TrimSpace(strArg(args, "action")))
	if action == "" {
		action = "list"
	}
	if action != "list" && action != "click" && action != "type" && action != "invoke" && action != "set_value" {
		return errResult("action 必须是 list / click / type / invoke / set_value")
	}
	if action == "set_value" {
		if _, ok := args["text"].(string); !ok {
			return errResult("set_value 必须提供 text")
		}
	}
	if action == "type" && strArg(args, "text") == "" {
		return errResult("action=type 需要非空 text")
	}
	verify, err := parseVerify(args["verify"])
	if err != nil {
		return paramError(err.Error())
	}
	if verify != nil && action == "list" {
		return paramError("verify 仅用于执行动作")
	}
	nth, nthGiven := intArgOK(args, "nth")
	if args["nth"] != nil && (!nthGiven || nth < 0) {
		return errResult("nth 必须是非负整数")
	}
	limit := 20
	if args["limit"] != nil {
		value, ok := intArgOK(args, "limit")
		if !ok {
			return errResult("limit 必须是整数")
		}
		limit = min(50, max(1, value))
	}
	scanLimit := limit
	if action != "list" && !nthGiven {
		scanLimit = max(2, limit)
	}
	if nthGiven && nth >= limit && action != "list" {
		return errResult("nth 超过 limit")
	}
	f := findOpts{
		Name:        query,
		Role:        strings.ToLower(strArg(args, "role")),
		Exact:       boolArg(args, "exact"),
		Regex:       boolArg(args, "regex"),
		Max:         scanLimit,
		Interactive: true,
	}
	mode, modeErr := readFindMode(args, action, f, nthGiven)
	if modeErr != nil {
		return paramError(modeErr.Error())
	}
	// 参数全部校验通过后才查窗口：窗口引用失效不该盖住参数错误（占位 verify、互斥字段等）。
	win, err := s.toolWindow(strArg(args, "window"))
	if err != nil {
		return errResult(err.Error())
	}
	if mode.anyMatch {
		return s.findAny(win, f)
	}
	if mode.native {
		hits, err := nativeButtons(win, f)
		if err != nil {
			return errResult(err.Error())
		}
		var out strings.Builder
		fmt.Fprintf(&out, "%d native button caption(s), read only", len(hits))
		for _, n := range hits {
			x, y := n.Rect.Center()
			fmt.Fprintf(&out, "\n%q at (%d,%d)", n.Name, x, y)
		}
		return textResult(out.String())
	}
	if mode.recentMs > 0 {
		return s.findRecent(win, f, time.Duration(mode.recentMs)*time.Millisecond)
	}
	if mode.snapshot {
		matches, err := s.index.search(win, mode.snapshotID, f, time.Now())
		if err != nil {
			return errResult(err.Error())
		}
		return textResult(fmt.Sprintf("snapshot_id=%d (historical)\n", mode.snapshotID) + formatFindMatches(query, matches))
	}
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	matches, scan, err := c.find(win.HWND, walkOpts{}, f)
	if err != nil {
		return errResult("Find 失败：" + err.Error())
	}
	if scan.Stop != "" {
		note := fmt.Sprintf("Find truncated (%s), narrow the search. ", scan.Stop)
		if action != "list" {
			return errResult(note + "未执行动作")
		}
		return textResult(note + formatFindMatches(query, matches))
	}
	// 行和行内按钮同时命中时，容器不再作为点击目标（叶子优先）。
	if action != "list" {
		matches = leafMatches(matches)
	}
	if len(matches) == 0 {
		note := "No interactive element matches " + fmt.Sprintf("%q", query) +
			". Try a shorter query, regex=true, or call Snapshot to see the names."
		if action != "list" {
			return errResult(note)
		}
		return textResult(note)
	}
	if action == "list" {
		return textResult(formatFindMatches(query, matches))
	}
	if len(matches) > 1 && !nthGiven {
		return errResult(fmt.Sprintf("Ambiguous match: %d interactive elements match %q. nth was not given, so nothing was %s. "+
			"Choose with nth=<index> or narrow the query:\n%s",
			len(matches), query, action, formatFindMatches(query, matches[:min(limit, len(matches))])))
	}
	index := 0
	if nthGiven {
		if nth < 0 || nth >= len(matches) {
			return errResult(fmt.Sprintf("nth=%d 越界：共 %d 个匹配（0 起）", nth, len(matches)))
		}
		index = nth
	}
	return s.actOnMatch(c, win, matches[index], args, action, verify)
}

func (s *probeServer) toolClick(args map[string]any) callResult {
	if w := strArg(args, "window"); strings.HasPrefix(w, windowIDPrefix) {
		if _, err := s.foregroundTarget(w); err != nil {
			return errResult(err.Error())
		}
	}
	at, ok, err := s.locate(args)
	if err != nil {
		return errResult(err.Error())
	}
	if !ok {
		return errResult("需要 loc、label、ref、image_loc 或 relative_loc")
	}
	if guard := s.guardTarget(at); guard != nil {
		return *guard
	}
	button := strings.ToLower(strings.TrimSpace(strArg(args, "button")))
	if button == "" {
		button = "left"
	}
	clicks := 1
	if _, ok := args["clicks"]; ok {
		clicks = intArg(args, "clicks")
	}
	if clicks < 0 {
		return errResult("clicks 必须 >= 0")
	}
	at.armVisual()
	if err := mouseClickN(at.x, at.y, button, clicks); err != nil {
		return errResult("点击失败：" + err.Error())
	}
	if clicks == 0 {
		return textResult(s.clickReceipt(at.x, at.y, at, fmt.Sprintf("Hovered at (%d,%d)", at.x, at.y)))
	}
	return textResult(s.clickReceipt(at.x, at.y, at, fmt.Sprintf("Clicked %d time(s) with %s at (%d,%d)", clicks, button, at.x, at.y)))
}

func (s *probeServer) toolScroll(args map[string]any) callResult {
	x, y, hasLoc, err := s.optionalLoc(args)
	if err != nil {
		return errResult(err.Error())
	}
	scrollType := strings.ToLower(strings.TrimSpace(strArg(args, "type")))
	if scrollType == "" {
		scrollType = "vertical"
	}
	direction := strings.ToLower(strings.TrimSpace(strArg(args, "direction")))
	if direction == "" {
		direction = "down"
	}
	times := intArg(args, "wheel_times")
	if times <= 0 {
		times = 1
	}
	if !hasLoc {
		x, y = 0, 0
	}
	if scrollType == "horizontal" {
		if direction != "left" && direction != "right" {
			return errResult("horizontal 滚动的 direction 必须是 left 或 right")
		}
		if err := mouseScrollH(x, y, times, direction); err != nil {
			return errResult("滚动失败：" + err.Error())
		}
		return textResult(fmt.Sprintf("Scrolled horizontal %s by %d wheel times", direction, times))
	}
	notches := times
	if direction == "down" {
		notches = -times
	}
	if err := mouseScroll(x, y, notches); err != nil {
		return errResult("滚动失败：" + err.Error())
	}
	return textResult(fmt.Sprintf("Scrolled vertical %s by %d wheel times", direction, times))
}

func (s *probeServer) toolMove(args map[string]any) callResult {
	point, err := s.resolveLoc(args)
	if err != nil {
		return errResult(err.Error())
	}
	if !boolArg(args, "drag") {
		if err := mouseMoveTo(point.x, point.y); err != nil {
			return errResult("移动失败：" + err.Error())
		}
		return textResult(fmt.Sprintf("Moved the mouse pointer to (%d,%d).", point.x, point.y))
	}
	fromX, fromY, hasFrom, err := s.optionalLocField(args, "from_loc")
	if err != nil {
		return errResult(err.Error())
	}
	if !hasFrom {
		fromX, fromY = cursorPos()
	}
	duration := floatArg(args, "duration")
	if duration < 0 || duration > 10 {
		return errResult("duration 必须在 0-10 秒内")
	}
	if err := mouseDrag(fromX, fromY, point.x, point.y, duration); err != nil {
		return errResult("拖拽失败：" + err.Error())
	}
	return textResult(fmt.Sprintf("Dragged from (%d,%d) to (%d,%d).", fromX, fromY, point.x, point.y))
}

// ===== 键盘、等待、剪贴板与多选 =====
func toolShortcut(args map[string]any) callResult {
	shortcut := strings.TrimSpace(strArg(args, "shortcut"))
	if shortcut == "" {
		return errResult("shortcut 不能为空")
	}
	if err := sendKeyChord(shortcut); err != nil {
		return errResult("快捷键失败：" + err.Error())
	}
	return textResult("Pressed " + shortcut + ".")
}

func toolWait(args map[string]any) callResult {
	seconds := intArg(args, "duration")
	if seconds <= 0 {
		return errResult("duration 必须是正整数秒")
	}
	if err := waitSeconds(seconds); err != nil {
		return errResult(err.Error())
	}
	return textResult(fmt.Sprintf("Waited for %d seconds.", seconds))
}

func (s *probeServer) toolWaitFor(args map[string]any) callResult {
	c, err := s.client()
	if err != nil {
		return errResult("UIA 初始化失败：" + err.Error())
	}
	o, err := parseSmartWait(args)
	if err != nil {
		return errResult(err.Error())
	}
	message, err := c.waitFor(o)
	if err != nil {
		return errResult(err.Error())
	}
	return textResult(message)
}

func toolClipboard(args map[string]any) callResult {
	mode := strings.ToLower(strings.TrimSpace(strArg(args, "mode")))
	switch mode {
	case "get":
		text, ok, err := clipboardGetText()
		if err != nil {
			return errResult(err.Error())
		}
		if !ok {
			return textResult("Clipboard is empty or contains non-text data.")
		}
		return textResult("Clipboard content:\n" + text)
	case "set":
		text, ok := args["text"]
		if !ok {
			return errResult("mode=set 时 text 必填")
		}
		s, _ := text.(string)
		if err := clipboardSetText(s); err != nil {
			return errResult(err.Error())
		}
		return textResult("Clipboard set to: " + truncate(s, 100))
	}
	return errResult("mode 必须是 get 或 set")
}

func toolDisplayInventory() callResult {
	text, err := displaysJSON()
	if err != nil {
		return errResult("枚举显示器失败：" + err.Error())
	}
	return textResult(text)
}

func (s *probeServer) toolMultiSelect(args map[string]any) callResult {
	pressCtrl := true
	if _, ok := args["press_ctrl"]; ok {
		pressCtrl = boolArg(args, "press_ctrl")
	}
	points, guard, err := s.multiPoints(args)
	if err != nil {
		return errResult(err.Error())
	}
	if len(points) == 0 {
		return errResult("locs 或 labels 至少给一个")
	}
	if err := selectChecked(points, pressCtrl, guard); err != nil {
		return errResult("MultiSelect 失败：" + err.Error())
	}
	var b strings.Builder
	b.WriteString("Multi-selected elements at:\n")
	for _, p := range points {
		fmt.Fprintf(&b, "(%d,%d)\n", p.x, p.y)
	}
	return textResult(strings.TrimRight(b.String(), "\n"))
}

func (s *probeServer) toolMultiEdit(args map[string]any) callResult {
	entries, guard, err := s.multiEditEntries(args)
	if err != nil {
		return errResult(err.Error())
	}
	if len(entries) == 0 {
		return errResult("locs 或 labels 至少给一个")
	}
	if err := editChecked(entries, guard); err != nil {
		return errResult("MultiEdit 失败：" + err.Error())
	}
	parts := make([]string, 0, len(entries))
	for _, e := range entries {
		parts = append(parts, fmt.Sprintf("(%d,%d) with text %q", e.x, e.y, truncate(e.text, 40)))
	}
	return textResult("Multi-edited elements at: " + strings.Join(parts, ", "))
}

// ===== 应用操作、截图与窗口列举 =====
func toolApp(args map[string]any) callResult {
	mode := strings.ToLower(strings.TrimSpace(strArg(args, "mode")))
	closeWithWorker := boolArg(args, "close_with_worker")
	switch mode {
	case "ensure":
		return ensureApp(strArg(args, "name"), closeWithWorker)
	case "packages":
		return packageList(strings.TrimSpace(strArg(args, "name")))
	case "launch":
		message, err := launchApp(strArg(args, "name"), closeWithWorker)
		if err != nil {
			return errResult(err.Error())
		}
		return textResult(message)
	case "launch_executable":
		executable := strings.TrimSpace(strArg(args, "executable"))
		if executable == "" {
			return errResult("mode=launch_executable 时 executable 必填")
		}
		argv, err := stringListArg(args, "args")
		if err != nil {
			return errResult("args 必须是字符串数组")
		}
		message, err := launchExecutable(executable, argv, strings.TrimSpace(strArg(args, "cwd")), closeWithWorker)
		if err != nil {
			return errResult(err.Error())
		}
		return textResult(message)
	case "resize":
		locX, locY, hasLoc, err := pointArg(args, "window_loc")
		if err != nil {
			return errResult("window_loc 必须是 [x,y]")
		}
		sizeW, sizeH, hasSize, err := pointArg(args, "window_size")
		if err != nil {
			return errResult("window_size 必须是 [w,h]")
		}
		var locSlice, sizeSlice []int
		if hasLoc {
			locSlice = []int{int(locX), int(locY)}
		}
		if hasSize {
			sizeSlice = []int{int(sizeW), int(sizeH)}
		}
		message, err := resizeApp(strArg(args, "name"), locSlice, sizeSlice)
		if err != nil {
			return errResult(err.Error())
		}
		return textResult(message)
	case "switch":
		message, err := switchApp(strArg(args, "name"))
		if err != nil {
			return errResult(err.Error())
		}
		return textResult(message)
	}
	return errResult("mode 必须是 packages / launch / launch_executable / resize / switch / ensure / navigate")
}

func (s *probeServer) toolScreenshot(args map[string]any) callResult {
	if raw, ok := args["changes_only"]; ok {
		on, valid := raw.(bool)
		if !valid {
			return errResult("changes_only 必须为布尔值")
		}
		if on {
			if len(args) != 2 || strings.TrimSpace(strArg(args, "window")) == "" {
				return errResult("changes_only 仅允许指定 window")
			}
			w, err := s.toolWindow(strArg(args, "window"))
			if err != nil {
				return errResult(err.Error())
			}
			return s.visual.changedWindow(w)
		}
	}
	scope, err := scopeFor(args)
	if err != nil {
		return errResult(err.Error())
	}
	var hwnd uintptr
	var frame targetFrame
	if window := strings.TrimSpace(strArg(args, "window")); window != "" {
		win, err := s.toolWindow(window)
		if err != nil {
			return errResult(err.Error())
		}
		hwnd = win.HWND
		if workerActive.Load() {
			frame = s.frame(win)
		}
	} else if workerActive.Load() {
		if win, err := inspectWindow(foregroundWindow()); err == nil {
			frame = s.frame(win)
		}
	}
	img, origin, err := scope.capture(hwnd)
	if err != nil {
		return errResult("截图失败：" + err.Error())
	}
	shot := s.shots.add(int32(img.Bounds().Dx()), int32(img.Bounds().Dy()), origin.Left, origin.Top, hwnd, frame)
	savePath := strings.TrimSpace(strArg(args, "save_path"))
	if savePath != "" {
		if err := saveNewPNG(img, savePath); err != nil {
			return errResult("保存失败：" + err.Error())
		}
		return textResult("截图已保存：" + savePath)
	}
	data, err := pngBytes(img)
	if err != nil {
		return errResult("PNG 编码失败：" + err.Error())
	}
	return callResult{Content: []contentItem{
		{Type: "text", Text: fmt.Sprintf("screenshot %dx%d origin=(%d,%d)", img.Bounds().Dx(), img.Bounds().Dy(), origin.Left, origin.Top) + shot.note()},
		pngContent(data),
	}}
}

func (s *probeServer) toolListWindows() callResult {
	var b strings.Builder
	index := 0
	for _, w := range listWindows() {
		id := ""
		if !minimizedWindow(w) && w.Rect.width() > 0 && w.Rect.height() > 0 {
			id = s.windowID(w)
		}
		fmt.Fprintf(&b, "[%d] hwnd=0x%x pid=%d rect=(%d,%d,%d,%d) %q window=%s foreground=%t\n",
			index, w.HWND, w.PID, w.Rect.Left, w.Rect.Top, w.Rect.width(), w.Rect.height(), w.Title, id, w.HWND == foregroundWindow())
		index++
	}
	// 无标题的可见弹层（菜单 / 弹出下拉）一并列出：只按标题枚举时它们在列表里完全不可见。
	for _, p := range listUntitledPopups() {
		id := ""
		if w, e := inspectWindow(p.HWND); e == nil {
			id = s.windowID(w)
		}
		fmt.Fprintf(&b, "[%d] hwnd=0x%x pid=%d rect=(%d,%d,%d,%d) \"\" class=%s untitled_popup window=%s foreground=%t\n",
			index, p.HWND, p.PID, p.Rect.Left, p.Rect.Top, p.Rect.width(), p.Rect.height(), p.Class, id, p.HWND == foregroundWindow())
		index++
	}
	return textResult(strings.TrimRight(b.String(), "\n"))
}

// ===== 结果构造与参数解析 =====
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
	v, _ := intArgOK(args, key)
	return v
}

func intArgOK(args map[string]any, key string) (int, bool) {
	v, exists := args[key]
	if !exists || v == nil {
		return 0, false
	}
	return toInt(decodeJSONish(v))
}

func floatArg(args map[string]any, key string) float64 {
	switch v := args[key].(type) {
	case float64:
		return v
	case int:
		return float64(v)
	case json.Number:
		f, _ := v.Float64()
		return f
	}
	return 0
}

func boolArg(args map[string]any, key string) bool {
	v := args[key]
	if b, ok := v.(bool); ok {
		return b
	}
	if s, ok := v.(string); ok {
		return strings.EqualFold(strings.TrimSpace(s), "true")
	}
	return false
}

func formatFindMatches(query string, matches []Node) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d match(es) for %q:\n", len(matches), query)
	for i, n := range matches {
		x, y := n.Rect.Center()
		fmt.Fprintf(&b, "  [%d] %q <%s> at (%d,%d)\n", i, n.Name, n.Role, x, y)
	}
	b.WriteString("The [n] indexes are for nth=, not element labels.")
	return b.String()
}

func cursorPos() (int32, int32) {
	var p point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&p)))
	return p.X, p.Y
}
