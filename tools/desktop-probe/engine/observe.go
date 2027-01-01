//go:build windows

package engine

// observe.go：按意图选择窗口摘要、紧凑控件、表单或带层级的观察。
// 只分页已经采集的行，截断树不签发引用。预算按 Unicode 字符计算，含页头。
import (
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

func observeSchema() map[string]any {
	schema := objSchema(map[string]any{
		"relocate":        strProp("With window only. Find a unique native form replacement by previous ref, same parent/role/name. Read-only; review returned ref before acting."),
		"window":          strProp("Unique window title regex. Defaults to foreground."),
		"intent":          strProp("auto (compact controls), adaptive (dense native caption preview; narrow by query for UIA refs, not exhaustive), status (no UIA), context (foreground focus and last target), form (fields and states), detail (hierarchy and bounds), buttons (native captions only, no refs)."),
		"vision_if_empty": boolProp("With adaptive and no query only: attach foreground window PNG if there are no controls."),
		"query":           strProp("Optional case-insensitive name substring."),
		"budget":          intProp("Maximum Unicode characters per response including header, 256..32000, default 4000."),
		"max_age_ms":      intProp("Allow 1..3000 ms old UIA data, refreshed on WinEvents. Omit for live data."),
		"cursor":          strProp("Next page of the same observation, 30 s. Use only with optional budget."),
	}, nil)
	schema["additionalProperties"] = false
	return schema
}

type observation struct {
	win            windowInfo
	at             time.Time
	header, cursor string
	lines          []string
	offset         int
}

func formRole(role string) bool {
	switch role {
	case "button", "edit", "checkbox", "radiobutton":
		return true
	}
	return false
}

func compactRows(nodes []Node, keys []string, intent, query string) []string {
	var lines []string
	query = strings.ToLower(query)
	protected := 0
	for i, n := range nodes {
		// 受保护输入框按界面顺序编号，Type(secret=…, protected=序号) 据此定位；序号不受查询过滤影响。
		guarded := n.Role == "edit" && (n.ItemStatus == "protected" || n.Password)
		if guarded {
			protected++
		}
		if n.Offscreen || n.Rect.Empty() {
			continue
		}
		if intent == "form" && !formRole(n.Role) {
			continue
		}
		if (intent == "auto" || intent == "adaptive") && !interactiveNode(n) && n.ItemStatus != "protected" && n.Role != "candidate" {
			continue
		}
		if n.ItemStatus == "protected" {
			n.Name = ""
		}
		if !strings.Contains(strings.ToLower(n.Name), query) {
			continue
		}
		key := "-"
		if i < len(keys) && keys[i] != "" && n.ItemStatus != "protected" {
			key = keys[i]
		}
		row := key + " " + n.Role
		if n.Name != "" {
			row += " " + strconv.Quote(truncate(n.Name, 160))
		} else if n.ItemStatus != "protected" && !n.Password {
			// 无名称控件：补 tooltip（HelpText）与自动化名，图标按钮一类不再是一行光秃秃的 button。
			if n.HelpText != "" {
				row += " tooltip=" + strconv.Quote(truncate(n.HelpText, 80))
			}
			if n.AutomationID != "" {
				row += " id=" + truncate(n.AutomationID, 60)
			}
		}
		if !n.Enabled {
			row += " disabled"
		}
		if n.ItemStatus != "" {
			row += " " + n.ItemStatus
		}
		if guarded {
			row += fmt.Sprintf(" #%d", protected)
		}
		if intent == "detail" {
			row = fmt.Sprintf("%s%s (%d,%d,%d,%d)", strings.Repeat(" ", min(n.Depth, 32)), row, n.Rect.X, n.Rect.Y, n.Rect.W, n.Rect.H)
		}
		lines = append(lines, row)
	}
	return lines
}

func (o *observation) page(budget int) callResult {
	start := o.offset
	header := fmt.Sprintf("%s rows=%d offset=%d", o.header, len(o.lines), start)
	left := budget - utf8.RuneCountInString(header) - 20 // 预留 next= 和随机游标
	var body strings.Builder
	for o.offset < len(o.lines) {
		line := o.lines[o.offset]
		size := 1 + utf8.RuneCountInString(line)
		if size > left {
			if o.offset > start {
				break
			}
			line = string([]rune(line)[:left-2]) + "…"
		}
		body.WriteByte('\n')
		body.WriteString(line)
		o.offset++
		left -= size
	}
	o.cursor = ""
	if o.offset < len(o.lines) {
		o.cursor = opaqueID()
		header += " next=" + o.cursor
	}
	return textResult(header + body.String())
}

// 仅紧凑模式尝试有界原生枚举。查询、层级观察或控件类型不明时完整遍历。
func (c *uiaClient) observeLive(win windowInfo, intent, query string) (snapResult, string, error) {
	if query == "" && (intent == "auto" || intent == "form") {
		f := &formScan{identify: true}
		scan := buttonScan{win: win, form: f, until: time.Now().Add(2 * time.Second)}
		if scan.enumerate() == nil && !f.fallback && len(f.pending) > 0 {
			if rows, _, err := c.formRows(win, f); err == nil && (intent == "form" || len(rows) > 2) {
				return snapResult{Nodes: rows}, "live form only", nil
			}
		}
	}
	snap, err := c.snapshot(win.HWND, walkOpts{TrackControls: true}, false)
	return snap, "live UIA", err
}

func (s *probeServer) toolObserve(args map[string]any) callResult {
	return s.observe(args, nil)
}

func (s *probeServer) observe(args map[string]any, bound *windowInfo) callResult {
	for k, v := range args {
		switch k {
		case "window", "intent", "query", "cursor", "relocate":
			if _, ok := v.(string); !ok {
				return paramError(k + " 必须是字符串")
			}
		case "budget", "max_age_ms", "vision_if_empty":
		default:
			return paramError("未知 Observe 参数 " + k)
		}
	}
	budget := 4000
	if _, given := args["budget"]; given {
		n, ok := intArgOK(args, "budget")
		if !ok || n < 256 || n > 32000 {
			return errResult("budget 应为 256..32000")
		}
		budget = n
	}
	if raw, ok := args["cursor"]; ok {
		o := &s.observation
		_, hasBudget := args["budget"]
		if len(args) > 2 || (len(args) == 2 && !hasBudget) {
			return paramError("分页只传 cursor 和可选 budget；首次观察请省略 cursor")
		}
		if o.cursor == "" || raw != o.cursor || time.Since(o.at) >= 30*time.Second {
			return errResult("游标无效或已过期，请省略 cursor 重新观察")
		}
		win, err := inspectWindow(o.win.HWND)
		if err != nil || !sameWindow(win, o.win) {
			return errResult("观察窗口已变化")
		}
		return o.page(budget)
	}
	intent := strArg(args, "intent")
	if intent == "" {
		intent = "auto"
	}
	switch intent {
	case "auto", "detail", "form", "buttons", "status", "adaptive", "context":
	default:
		return paramError("未知观察意图")
	}
	age, err := snapshotReuseAge(args)
	if err != nil {
		return paramError(err.Error())
	}
	vision, valid := args["vision_if_empty"].(bool)
	if _, given := args["vision_if_empty"]; given && (!valid || intent != "adaptive" || args["query"] != nil) {
		return paramError("vision_if_empty 仅用于无查询的 adaptive 观察")
	}
	if age > 0 && (intent == "status" || intent == "buttons" || intent == "adaptive" || intent == "context") {
		return paramError("该观察模式只支持实时读取，请省略 max_age_ms")
	}
	if _, given := args["relocate"]; given && (len(args) != 2 || strings.TrimSpace(strArg(args, "window")) == "") {
		return paramError("relocate 仅接受明确 window")
	}
	win, err := s.toolWindow(strArg(args, "window"))
	if err != nil {
		return errResult(err.Error())
	}
	title := truncate(strconv.Quote(win.Title), 56)
	if bound != nil && (win != *bound || foregroundWindow() != win.HWND) {
		return errResult("观察目标变化")
	}
	if key, ok := args["relocate"].(string); ok {
		return s.relocateForm(win, key)
	}
	if intent == "context" {
		if args["query"] != nil {
			return errResult("context 不接受 query")
		}
		return s.controlContext(win, title)
	}
	if intent == "status" {
		if args["query"] != nil {
			return errResult("status 不接受 query")
		}
		return textResult(fmt.Sprintf("window=%s foreground=%t rect=(%d,%d,%d,%d)", title, foregroundWindow() == win.HWND, win.Rect.Left, win.Rect.Top, win.Rect.width(), win.Rect.height()))
	}
	now := time.Now()
	var frame targetFrame
	if workerActive.Load() {
		frame = s.frame(win)
	}
	var nodes []Node
	var keys []string
	source := "live"
	if intent == "buttons" {
		nodes, err = nativeButtons(win, findOpts{Max: nativeScanBudget + 1})
		if err != nil {
			return errResult(err.Error())
		}
		source = "native captions only"
	} else {
		c, err := s.client()
		if err != nil {
			return errResult(err.Error())
		}
		var snap snapResult
		var at time.Time
		if age > 0 {
			if intent == "form" {
				s.reuse.markChoices(win)
			}
			snap, at, err = s.reuse.capture(c, win, age)
		} else {
			s.reuse.clear()
			if intent == "adaptive" {
				snap, source, err = c.adaptive(win, strArg(args, "query"))
			} else {
				snap, source, err = c.observeLive(win, intent, strArg(args, "query"))
			}
		}
		if err != nil {
			return errResult(err.Error())
		}
		if intent == "auto" && age == 0 && snap.Stop == "" {
			snap, source, err = s.assess(c, win, snap, source)
			if err != nil {
				return errResult(err.Error())
			}
		}
		if snap.Stop != "" {
			return errResult("Observe truncated: " + snap.Stop)
		}
		if current, e := inspectWindow(win.HWND); e != nil || current != win {
			return errResult("观察期间窗口变化")
		}
		if !at.IsZero() {
			now = at
			source = s.reuse.note(time.Now())
		}
		nodes = snap.Nodes
		if source != "caption preview" {
			if workerActive.Load() {
				if frame.current(s.ownerKey()) != nil || !at.IsZero() {
					s.refs.refs = nil
				} else {
					if s.refs.frame.events != nil && (s.refs.frame.epoch != frame.epoch || s.refs.frame.owner != frame.owner || s.refs.frame.activity != frame.activity || s.refs.frame.dpi != frame.dpi) {
						s.refs.refs = nil
					}
					s.refs.frame = frame
					s.refs.owner = s.ownerKey
					keys = s.refs.bind(win, nodes, now)
				}
			} else {
				keys = s.refs.bind(win, nodes, now)
			}
		}
	}
	lines, expanded := observationRows(nodes, keys, intent, strArg(args, "query"))
	if expanded {
		source += " fallback=detail"
	}
	token := s.windowID(win)
	if token != "" {
		title = "window=" + token + " " + title
	}
	s.observation = observation{win: win, at: now, header: fmt.Sprintf("%s %s %s", intent, source, title), lines: lines}
	out := s.observation.page(budget)
	if vision && len(lines) == 0 {
		return s.emptyVision(win, out)
	}
	return out
}

func observationRows(nodes []Node, keys []string, intent, query string) ([]string, bool) {
	lines := compactRows(nodes, keys, intent, query)
	if intent == "auto" && len(lines) <= 2 && len(nodes) > len(lines) {
		detail := compactRows(nodes, keys, "detail", query)
		if len(detail) > len(lines) {
			return detail, true
		}
	}
	return lines, false
}
