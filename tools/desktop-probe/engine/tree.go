//go:build windows

package engine

// tree.go：UIA 树遍历、按名查找与语义动作（探针版：不做元素 ID 缓存，命中即用）。

import (
	"fmt"
	"regexp"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

type read struct{ cached, current int }

var (
	rdControlType = read{sElemCachedControlType, sElemCurrentControlType}
	rdName        = read{sElemCachedName, sElemCurrentName}
	rdAutoID      = read{sElemCachedAutomationId, sElemCurrentAutomationId}
	rdClass       = read{sElemCachedClassName, sElemCurrentClassName}
	rdHelp        = read{sElemCachedHelpText, sElemCurrentHelpText}
	rdFramework   = read{sElemCachedFrameworkId, sElemCurrentFrameworkId}
	rdItemStatus  = read{sElemCachedItemStatus, sElemCurrentItemStatus}
	rdRect        = read{sElemCachedBoundingRect, sElemCurrentBoundingRect}
	rdEnabled     = read{sElemCachedIsEnabled, sElemCurrentIsEnabled}
	rdOffscreen   = read{sElemCachedIsOffscreen, sElemCurrentIsOffscreen}
	rdFocusable   = read{sElemCachedIsKeyboardFocus, sElemCurrentIsKeyboardFocus}
	rdFocused     = read{sElemCachedHasKeyboardFocus, sElemCurrentHasKeyboardFocus}
	rdPassword    = read{sElemCachedIsPassword, sElemCurrentIsPassword}
)

// Rect 是物理像素的虚拟桌面绝对坐标。
type Rect struct {
	X int32 `json:"x"`
	Y int32 `json:"y"`
	W int32 `json:"w"`
	H int32 `json:"h"`
}

func (r Rect) Empty() bool { return r.W <= 0 || r.H <= 0 }
func (r Rect) Center() (int32, int32) {
	return r.X + r.W/2, r.Y + r.H/2
}

// Node 是快照里的一行。
type Node struct {
	ID           int      `json:"id"`
	Depth        int      `json:"depth"`
	Role         string   `json:"role"`
	Name         string   `json:"name,omitempty"`
	AutomationID string   `json:"automation_id,omitempty"`
	Class        string   `json:"class,omitempty"`
	Value        string   `json:"value,omitempty"`
	Rect         Rect     `json:"rect"`
	Enabled      bool     `json:"enabled"`
	Offscreen    bool     `json:"offscreen,omitempty"`
	Focusable    bool     `json:"focusable,omitempty"`
	Focused      bool     `json:"focused,omitempty"`
	Password     bool     `json:"password,omitempty"`
	Actions      []string `json:"actions,omitempty"`
	HelpText     string   `json:"help,omitempty"`
	ItemStatus   string   `json:"item_status,omitempty"`
	Framework    string   `json:"framework,omitempty"`
	HWND         uintptr  `json:"hwnd,omitempty"`
	runtimeID    string   // UIA 身份只留在进程内，不能当作模型可填写参数
	parentPath   string
	dialog       bool // provider-described dialog, used only for snapshot grouping
}

type snapResult struct {
	Root      Node
	Nodes     []Node
	Visited   int
	Stop      string
	TookMS    int64
	FindAll   bool
	ProfileMS map[string]int64
	kept      []obj
}

func (c *uiaClient) str(e obj, r read) string {
	if s, err := e.stringProp(r.cached); err == nil {
		c.cacheHits.Add(1)
		return s
	}
	c.cacheMisses.Add(1)
	s, _ := e.stringProp(r.current)
	return s
}

func (c *uiaClient) num(e obj, r read) int32 {
	if v, err := e.intProp(r.cached); err == nil {
		c.cacheHits.Add(1)
		return v
	}
	c.cacheMisses.Add(1)
	v, _ := e.intProp(r.current)
	return v
}

func (c *uiaClient) flag(e obj, r read) bool {
	if v, err := e.boolProp(r.cached); err == nil {
		c.cacheHits.Add(1)
		return v
	}
	c.cacheMisses.Add(1)
	v, _ := e.boolProp(r.current)
	return v
}

func (c *uiaClient) rect(e obj, r read) Rect {
	var v rect
	if got, err := e.rectProp(r.cached); err == nil {
		c.cacheHits.Add(1)
		v = got
	} else {
		c.cacheMisses.Add(1)
		v, _ = e.rectProp(r.current)
	}
	return Rect{X: v.Left, Y: v.Top, W: v.Right - v.Left, H: v.Bottom - v.Top}
}

func (c *uiaClient) rowOf(e obj, depth int, withActions bool) Node {
	n := c.rowCore(e, depth)
	if withActions {
		n.Actions, n.Value = c.patternFacts(e)
	}
	return n
}

// 某些 WinForms TreeView 把子项也报告为 tree，仅对确有 SelectionItem 的节点改判。
func (c *uiaClient) elementRole(e obj) string {
	role := controlTypeName(c.num(e, rdControlType))
	if role == "tree" {
		if p, ok := e.pattern(patSelectionItem, &iidSelItemPattern); ok {
			p.release()
			return "treeitem"
		}
	}
	return role
}

// rowCore 只读匹配与定位字段。
func (c *uiaClient) rowCore(e obj, depth int) Node {
	return Node{
		Depth:     depth,
		Role:      c.elementRole(e),
		Name:      strings.TrimSpace(c.str(e, rdName)),
		Rect:      c.rect(e, rdRect),
		Enabled:   c.flag(e, rdEnabled),
		Offscreen: c.flag(e, rdOffscreen),
	}
}

func (c *uiaClient) rowFor(e obj, depth int, opts walkOpts) Node {
	if opts.Lean {
		return c.rowCore(e, depth)
	}
	return c.rowOf(e, depth, opts.Actions)
}

// patternFacts 只报告支持的 Pattern 与 Value；状态读数留给后续版本。
func (c *uiaClient) patternFacts(e obj) ([]string, string) {
	var actions []string
	var value string
	type item struct {
		id   int32
		iid  *windows.GUID
		name string
	}
	items := []item{
		{patInvoke, &iidInvokePattern, "invoke"},
		{patValue, &iidValuePattern, "value"},
		{patToggle, &iidTogglePattern, "toggle"},
		{patExpandCollapse, &iidExpandPattern, "expand"},
		{patSelectionItem, &iidSelItemPattern, "select"},
		{patScrollItem, &iidScrollItemPatt, "scroll"},
	}
	for _, it := range items {
		p, ok := e.pattern(it.id, it.iid)
		if !ok {
			continue
		}
		actions = append(actions, it.name)
		if it.id == patValue {
			if v, err := p.stringProp(sPatternFirst + 3); err == nil { // get_CachedValue
				value = v
			} else if v, err := p.stringProp(sPatternFirst + 1); err == nil { // get_CurrentValue
				value = v
			}
		}
		p.release()
	}
	return actions, value
}

type walkState struct {
	parentPath    string
	c             *uiaClient
	maxDepth      int
	maxNodes      int
	deadline      time.Time
	visited       int
	stop          string
	partial       string // 局部截断仍须继续兄弟分支，但不能据此断言唯一
	opts          walkOpts
	childrenCache obj
	visit         func(e obj, n Node) (bool, error)
	kept          []obj
	tChildren     time.Duration
	tRows         time.Duration
	tArray        time.Duration
}

func (st *walkState) finished() bool {
	return st.stop != "" || (st.opts.Done != nil && st.opts.Done())
}

func (st *walkState) walkWalker(parent obj, depth int) error {
	if depth > st.maxDepth {
		st.partial = "depth"
		return nil
	}
	child, err := firstChild(st.c.walker, parent, st.c.cacheElem)
	if err != nil {
		return err
	}
	for child != 0 {
		st.visited++
		if st.visited > st.maxNodes {
			child.release()
			st.stop = "nodes"
			return nil
		}
		if time.Now().After(st.deadline) {
			child.release()
			st.stop = "budget"
			return nil
		}
		n := Node{}
		keep := false
		if st.opts.QuickMatch == nil || st.opts.QuickMatch(child) {
			n = st.c.rowFor(child, depth, st.opts)
			var err error
			keep, err = st.visit(child, n)
			if err != nil {
				child.release()
				return err
			}
		}
		if keep {
			st.kept = append(st.kept, child)
		}
		if st.finished() {
			if !keep {
				child.release()
			}
			return nil
		}
		if err := st.walkWalker(child, depth+1); err != nil {
			if !keep {
				child.release()
			}
			return err
		}
		if st.finished() {
			if !keep {
				child.release()
			}
			return nil
		}
		next, err := nextSibling(st.c.walker, child, st.c.cacheElem)
		if !keep {
			child.release()
		}
		if err != nil {
			return err
		}
		child = next
	}
	return nil
}

// containerRoles 是"可能还有子节点"的控件类型。按钮/文本/编辑框这类叶子占密集窗口的绝大多数，
// 对它们跳过 GetCachedChildren 能省掉每节点一次跨进程调用；未知类型保守地按容器处理。
var containerRoles = map[string]bool{
	"window": true, "pane": true, "group": true, "list": true, "listitem": true,
	"tree": true, "treeitem": true, "menu": true, "menubar": true, "menuitem": true,
	"toolbar": true, "tab": true, "tabitem": true, "table": true, "datagrid": true,
	"dataitem": true, "document": true, "custom": true, "statusbar": true, "header": true,
	"headeritem": true, "titlebar": true, "splitbutton": true, "combobox": true,
	"appbar": true, "semanticzoom": true, "calendar": true, "thumb": true, "spinner": true,
}

func maybeHasChildren(role string) bool {
	if role == "unknown" || strings.HasPrefix(role, "type-") {
		return true
	}
	if containerRoles[role] {
		return true
	}
	return false
}

// walkCached 与 wheel 同法：每个父节点一次 BuildUpdatedCache(Children)，子节点属性随缓存带出。
// 精简缓存只带 5 个属性，避免 provider 为不需要的字段做额外工作。
func (st *walkState) walkCached(parent obj, depth int, allowChildren bool) error {
	if !allowChildren || st.finished() {
		return nil
	}
	if depth > st.maxDepth {
		st.partial = "depth"
		return nil
	}
	t0 := time.Now()
	dummy, err := parent.updatedCache(st.childrenCache)
	st.tChildren += time.Since(t0)
	if err != nil {
		return st.walkWalker(parent, depth)
	}
	defer dummy.release()
	t0 = time.Now()
	arr, err := dummy.cachedChildren()
	st.tChildren += time.Since(t0)
	if err != nil {
		return st.walkWalker(parent, depth)
	}
	if arr == 0 {
		return nil // 叶子
	}
	defer arr.release()
	t0 = time.Now()
	n, err := arr.arrayLength()
	st.tArray += time.Since(t0)
	if err != nil {
		return err
	}
	for i := int32(0); i < n; i++ {
		t0 = time.Now()
		child, err := arr.arrayItem(i)
		st.tArray += time.Since(t0)
		if err != nil || child == 0 {
			st.partial = "unavailable"
			continue
		}
		st.visited++
		if st.visited > st.maxNodes {
			child.release()
			st.stop = "nodes"
			return nil
		}
		if time.Now().After(st.deadline) {
			child.release()
			st.stop = "budget"
			return nil
		}
		keep := false
		row := Node{}
		matched := st.opts.QuickMatch == nil || st.opts.QuickMatch(child)
		if matched {
			t0 = time.Now()
			row = st.c.rowFor(child, depth, st.opts)
			if st.opts.TrackControls && st.childrenCache == st.c.cacheTracked {
				row.AutomationID, _ = child.stringProp(sElemCachedAutomationId)
				row.Class, _ = child.stringProp(sElemCachedClassName)
				if row.Role == "pane" || row.Role == "group" || row.Role == "window" {
					local, _ := child.stringProp(sElemCachedLocalizedCtrlType)
					row.dialog = strings.EqualFold(local, "dialog") || local == "对话框" || local == "對話方塊"
				}
				row.parentPath = st.parentPath
				if row.Name == "" {
					// 无名称控件补 tooltip（UIA HelpText），Observe 据此区分图标按钮一类的无名控件。
					row.HelpText = strings.TrimSpace(st.c.str(child, rdHelp))
				}
				if h, err := child.hwndProp(sElemCachedNativeWindowHandle); err == nil {
					row.HWND = h
				}
			}
			st.tRows += time.Since(t0)
			var visitErr error
			keep, visitErr = st.visit(child, row)
			if visitErr != nil {
				child.release()
				return visitErr
			}
		}
		if keep {
			st.kept = append(st.kept, child)
		}
		// 名称过滤只决定是否提交本行；未命中的容器仍可能包含目标。
		role := row.Role
		if !matched {
			role = controlTypeName(st.c.num(child, rdControlType))
		}
		childAllows := maybeHasChildren(role)
		parentPath := st.parentPath
		if st.opts.TrackControls && childAllows {
			st.parentPath += fmt.Sprintf("/%q:%q:%q:%q", row.Role, row.Class, row.AutomationID, truncate(row.Name, 80))
		}
		walkErr := st.walkCached(child, depth+1, childAllows)
		st.parentPath = parentPath
		if err := walkErr; err != nil {
			if !keep {
				child.release()
			}
			return err
		}
		if !keep {
			child.release()
		}
		if st.finished() {
			return nil
		}
	}
	return nil
}

func (st *walkState) releaseKept() {
	for i := range st.kept {
		st.kept[i].release()
	}
	st.kept = nil
}

type walkOpts struct {
	MaxDepth      int
	MaxNodes      int
	Budget        time.Duration
	Actions       bool // Snapshot 是否逐节点探测 Pattern（默认关；Find 恒关）
	Lean          bool // Find 轻量行：只读匹配与定位字段
	TrackControls bool
	// QuickMatch 命中前只读名字/角色；返回 false 的节点连行都不建，只继续下钻。
	QuickMatch func(e obj) bool
	Done       func() bool // 与 visit 的保留句柄标志独立
}

// VS Code 与 WPS 表格实测会超过 14 层；仍受节点数和总耗时限制。
const defaultTreeDepth = 32

func (o walkOpts) withDefaults() walkOpts {
	if o.MaxDepth <= 0 {
		o.MaxDepth = defaultTreeDepth
	}
	if o.MaxNodes <= 0 {
		o.MaxNodes = 2000 // 包含不可见后代，Chrome 300 行夹具实际访问 1222 个节点
	}
	if o.Budget <= 0 {
		o.Budget = 5 * time.Second
	}
	return o
}

// walkTree 在 worker 线程上遍历 hwnd 的子树；hwnd=0 表示整桌面根（探针不默认开放）。
func (c *uiaClient) walkTree(hwnd uintptr, opts walkOpts, visit func(e obj, n Node) (bool, error)) (snapResult, error) {
	opts = opts.withDefaults()
	var out snapResult
	err := c.do(func() error {
		started := time.Now()
		var root obj
		var err error
		if hwnd == 0 {
			root, err = c.auto.desktopRoot()
		} else {
			root, err = c.auto.elementFromWindow(hwnd)
		}
		if err != nil {
			return err
		}
		defer root.release()

		subtreeCache := c.cacheElem // 根节点属性（Children 模式由 walkCached 逐层缓存）
		childrenCache := c.cacheChildren
		if opts.Actions {
			subtreeCache = c.cacheElem
			childrenCache = c.cacheChildrenFull
		} else if opts.TrackControls && c.cacheTracked != 0 {
			childrenCache = c.cacheTracked
		}
		buildStart := time.Now()
		cachedRoot, cacheErr := root.updatedCache(subtreeCache)
		rootBuild := time.Since(buildStart)
		if cacheErr != nil {
			cachedRoot = root
		} else {
			defer cachedRoot.release()
		}
		st := &walkState{
			c:             c,
			maxDepth:      opts.MaxDepth,
			maxNodes:      opts.MaxNodes,
			deadline:      started.Add(opts.Budget),
			opts:          opts,
			childrenCache: childrenCache,
			visit:         visit,
		}
		rootNode := c.rowFor(cachedRoot, 0, opts)
		rootNode.ID = 0
		out.Root = rootNode
		if walkErr := st.walkCached(cachedRoot, 1, true); walkErr != nil {
			st.releaseKept()
			return walkErr
		}
		out.Visited = st.visited
		out.Stop = st.stop
		if out.Stop == "" {
			out.Stop = st.partial
		}
		out.kept = st.kept
		out.TookMS = time.Since(started).Milliseconds()
		out.ProfileMS = map[string]int64{
			"root_build": rootBuild.Milliseconds(),
			"children":   st.tChildren.Milliseconds(),
			"rows":       st.tRows.Milliseconds(),
			"array":      st.tArray.Milliseconds(),
		}
		return nil
	})
	return out, err
}

// snapshot 收集整棵子树（默认过滤掉 offscreen 节点）。
func (c *uiaClient) snapshot(hwnd uintptr, opts walkOpts, includeOffscreen bool) (snapResult, error) {
	nodes := make([]Node, 0, 128)
	out, err := c.walkTree(hwnd, opts, func(e obj, n Node) (bool, error) {
		if !includeOffscreen && n.Offscreen {
			return false, nil
		}
		if opts.TrackControls && (n.Role == "edit" || n.Role == "checkbox" || n.Role == "radiobutton") {
			depth := n.Depth
			n, _ = formRow(e, n)
			n.Depth = depth
		}
		if opts.TrackControls && interactiveNode(n) && n.ItemStatus != "protected" {
			n.runtimeID = elementRuntimeID(e)
		}
		nodes = append(nodes, n)
		return false, nil
	})
	if err != nil {
		return out, err
	}
	for i := range nodes {
		nodes[i].ID = i + 1
	}
	out.Nodes = nodes
	releaseObjs(out.kept)
	out.kept = nil
	return out, nil
}

type findOpts struct {
	Name        string
	Exact       bool
	Regex       bool
	Role        string
	Max         int
	Interactive bool // MCP Find 只列可交互项，WaitFor(text) 仍能查静态文本
	EnabledOnly bool
	UseFindAll  bool // 显式启用 UIA 条件查找（默认走缓存遍历）
	re          *regexp.Regexp
}

func (f *findOpts) compile() error {
	if !f.Regex || f.Name == "" {
		return nil
	}
	re, err := regexp.Compile("(?i)" + f.Name)
	if err != nil {
		return fmt.Errorf("正则无效：%v", err)
	}
	f.re = re
	return nil
}

func (f findOpts) match(n Node) bool {
	if n.Offscreen || (f.EnabledOnly && !n.Enabled) || (f.Interactive && !interactiveNode(n)) {
		return false
	}
	if f.re != nil {
		if !f.re.MatchString(n.Name) {
			return false
		}
	} else if f.Name != "" {
		if f.Exact {
			if !strings.EqualFold(n.Name, f.Name) {
				return false
			}
		} else if !strings.Contains(strings.ToLower(n.Name), strings.ToLower(f.Name)) {
			return false
		}
	}
	if f.Role != "" && !strings.EqualFold(n.Role, f.Role) {
		return false
	}
	return true
}

// applyQuickMatch 给查找配置"名字先行"早过滤：不匹配的节点不读其余属性。
func (c *uiaClient) applyQuickMatch(opts *walkOpts, f findOpts) {
	needle := strings.ToLower(f.Name)
	opts.QuickMatch = func(e obj) bool {
		name := strings.TrimSpace(c.str(e, rdName))
		if f.Exact {
			if !strings.EqualFold(name, f.Name) {
				return false
			}
		} else if !strings.Contains(strings.ToLower(name), needle) {
			return false
		}
		if f.Role != "" {
			role := c.elementRole(e)
			if !strings.EqualFold(role, f.Role) {
				return false
			}
		}
		return true
	}
}

// findAllByName 用 UIA 条件查找（provider 侧一次 Descendants 遍历），只支持 name 精确匹配。
// 返回的节点与 kept 句柄一一对应，调用方负责 releaseObjs(kept)。
func (c *uiaClient) findAllByName(hwnd uintptr, name string, limit int) ([]Node, []obj, error) {
	var nodes []Node
	var kept []obj
	err := c.do(func() error {
		root, err := c.auto.elementFromWindow(hwnd)
		if err != nil {
			return err
		}
		defer root.release()
		cond, err := c.auto.nameCondition(name)
		if err != nil {
			return err
		}
		defer cond.release()
		arr, err := root.findAllBuildCache(treeScopeDescendants, cond, c.cacheElem)
		if err != nil {
			return err
		}
		if arr == 0 {
			return nil
		}
		defer arr.release()
		n, err := arr.arrayLength()
		if err != nil {
			return err
		}
		for i := int32(0); i < n; i++ {
			child, err := arr.arrayItem(i)
			if err != nil || child == 0 {
				continue
			}
			nodes = append(nodes, c.rowCore(child, 0))
			kept = append(kept, child)
			if limit > 0 && len(nodes) >= limit {
				break
			}
		}
		return nil
	})
	if err != nil {
		releaseObjs(kept)
		return nil, nil, err
	}
	return nodes, kept, nil
}

// find 返回匹配节点（最多 Max 个，默认 20）。
func (c *uiaClient) find(hwnd uintptr, opts walkOpts, f findOpts) ([]Node, snapResult, error) {
	if f.Max <= 0 {
		f.Max = 20
	}
	if err := f.compile(); err != nil {
		return nil, snapResult{}, err
	}
	started := time.Now()
	if f.UseFindAll && !f.Regex && f.Exact && strings.TrimSpace(f.Name) != "" {
		nodes, kept, err := c.findAllByName(hwnd, f.Name, f.Max*4)
		if err == nil {
			defer releaseObjs(kept)
			outNodes := make([]Node, 0, f.Max)
			for _, n := range nodes {
				if n.Offscreen {
					continue
				}
				if f.Role != "" && !strings.EqualFold(n.Role, f.Role) {
					continue
				}
				n.ID = len(outNodes) + 1
				outNodes = append(outNodes, n)
				if len(outNodes) >= f.Max {
					break
				}
			}
			return outNodes, snapResult{Visited: len(nodes), TookMS: time.Since(started).Milliseconds(), FindAll: true}, nil
		}
		// provider 不支持条件查找时退回遍历。
	}
	opts.Lean = true
	opts.Actions = false
	if f.re == nil {
		c.applyQuickMatch(&opts, f)
	}
	var matches []Node
	opts.Done = func() bool { return len(matches) >= f.Max }
	out, err := c.walkTree(hwnd, opts, func(e obj, n Node) (bool, error) {
		if !f.match(n) {
			return false, nil
		}
		n.ID = len(matches) + 1
		matches = append(matches, n)
		return false, nil
	})
	releaseObjs(out.kept)
	out.kept = nil
	return matches, out, err
}

func releaseObjs(objs []obj) {
	for i := range objs {
		objs[i].release()
	}
}

// actOn 对单个元素执行语义动作；value 动作需要 value 参数。
func actOn(e obj, action, value string) error {
	switch strings.ToLower(action) {
	case "invoke":
		p, ok := e.pattern(patInvoke, &iidInvokePattern)
		if !ok {
			return fmt.Errorf("元素不支持 invoke（可用 click 按坐标点击）")
		}
		defer p.release()
		return wrapOp("InvokePattern.Invoke", call(p, sPatternFirst))
	case "value":
		p, ok := e.pattern(patValue, &iidValuePattern)
		if !ok {
			return fmt.Errorf("元素不支持 value")
		}
		defer p.release()
		bstr, err := allocBstr(value)
		if err != nil {
			return err
		}
		defer procSysFreeString.Call(bstr)
		return wrapOp("ValuePattern.SetValue", call(p, sPatternFirst, bstr))
	case "toggle":
		p, ok := e.pattern(patToggle, &iidTogglePattern)
		if !ok {
			return fmt.Errorf("元素不支持 toggle")
		}
		defer p.release()
		return wrapOp("TogglePattern.Toggle", call(p, sPatternFirst))
	case "expand":
		p, ok := e.pattern(patExpandCollapse, &iidExpandPattern)
		if !ok {
			return fmt.Errorf("元素不支持 expand")
		}
		defer p.release()
		return wrapOp("ExpandCollapsePattern.Expand", call(p, sPatternFirst))
	case "select":
		p, ok := e.pattern(patSelectionItem, &iidSelItemPattern)
		if !ok {
			return fmt.Errorf("元素不支持 select")
		}
		defer p.release()
		return wrapOp("SelectionItemPattern.Select", call(p, sPatternFirst))
	}
	return fmt.Errorf("不支持的动作 %q", action)
}

// actByFind 重新遍历并只对唯一匹配执行动作；多个匹配时报歧义。
func (c *uiaClient) actByFind(hwnd uintptr, opts walkOpts, f findOpts, action, value string) (Node, error) {
	if err := f.compile(); err != nil {
		return Node{}, err
	}
	if f.UseFindAll && !f.Regex && f.Exact && strings.TrimSpace(f.Name) != "" {
		nodes, kept, err := c.findAllByName(hwnd, f.Name, 0)
		if err == nil {
			defer releaseObjs(kept)
			var indexes []int
			for i, n := range nodes {
				if n.Offscreen {
					continue
				}
				if f.Role != "" && !strings.EqualFold(n.Role, f.Role) {
					continue
				}
				indexes = append(indexes, i)
			}
			if len(indexes) == 0 {
				return Node{}, fmt.Errorf("没有匹配 %q 的元素", f.Name)
			}
			if len(indexes) > 1 {
				return Node{}, fmt.Errorf("匹配 %q 的元素不唯一（%d 个），先收窄 name 或补 role", f.Name, len(indexes))
			}
			i := indexes[0]
			if err := actOn(kept[i], action, value); err != nil {
				return nodes[i], err
			}
			return nodes[i], nil
		}
		// provider 不支持条件查找时退回遍历。
	}
	opts.Lean = true
	opts.Actions = false
	if f.re == nil {
		c.applyQuickMatch(&opts, f)
	}
	var target Node
	var count int
	opts.Done = func() bool { return count >= 2 }
	out, err := c.walkTree(hwnd, opts, func(e obj, n Node) (bool, error) {
		if !f.match(n) {
			return false, nil
		}
		count++
		if count > 1 {
			return false, nil
		}
		target = n
		return true, nil
	})
	defer releaseObjs(out.kept)
	if err != nil {
		return Node{}, err
	}
	if out.Stop != "" {
		return Node{}, fmt.Errorf("查找不完整 (%s)，取消动作", out.Stop)
	}
	if count == 0 {
		return Node{}, fmt.Errorf("没有匹配 %q 的元素", f.Name)
	}
	if count > 1 || len(out.kept) != 1 {
		return Node{}, fmt.Errorf("匹配 %q 的元素不唯一（至少 %d 个），先收窄 name 或补 role", f.Name, count)
	}
	if err := actOn(out.kept[0], action, value); err != nil {
		return target, err
	}
	return target, nil
}

// ===== 文本渲染 =====

var controlTypeNames = map[int32]string{
	50000: "button", 50001: "calendar", 50002: "checkbox", 50003: "combobox", 50004: "edit",
	50005: "hyperlink", 50006: "image", 50007: "listitem", 50008: "list", 50009: "menu",
	50010: "menubar", 50011: "menuitem", 50012: "progressbar", 50013: "radiobutton",
	50014: "scrollbar", 50015: "slider", 50016: "spinner", 50017: "statusbar", 50018: "tab",
	50019: "tabitem", 50020: "text", 50021: "toolbar", 50022: "tooltip", 50023: "tree",
	50024: "treeitem", 50025: "custom", 50026: "group", 50027: "thumb", 50028: "datagrid",
	50029: "dataitem", 50030: "document", 50031: "splitbutton", 50032: "window", 50033: "pane",
	50034: "header", 50035: "headeritem", 50036: "table", 50037: "titlebar", 50038: "separator",
	50039: "semanticzoom", 50040: "appbar",
}

func controlTypeName(id int32) string {
	if name, ok := controlTypeNames[id]; ok {
		return name
	}
	if id == 0 {
		return "unknown"
	}
	return fmt.Sprintf("type-%d", id)
}

func formatSnapshot(s snapResult, windowTitle string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "<window title=%q role=%s rect=(%d,%d,%d,%d) nodes=%d visited=%d took_ms=%d",
		windowTitle, s.Root.Role, s.Root.Rect.X, s.Root.Rect.Y, s.Root.Rect.W, s.Root.Rect.H,
		len(s.Nodes), s.Visited, s.TookMS)
	if s.Stop != "" {
		fmt.Fprintf(&b, " truncated=%s", s.Stop)
	}
	b.WriteString(">\n")
	for _, n := range s.Nodes {
		b.WriteString(formatNode(n))
		b.WriteByte('\n')
	}
	b.WriteString("</window>")
	return b.String()
}

func formatNode(n Node) string {
	var b strings.Builder
	b.WriteString(strings.Repeat("  ", n.Depth))
	b.WriteString(n.Role)
	if n.Name != "" {
		fmt.Fprintf(&b, " %q", n.Name)
	} else if n.HelpText != "" && n.ItemStatus != "protected" && !n.Password {
		fmt.Fprintf(&b, " tooltip=%q", truncate(n.HelpText, 80))
	}
	if n.AutomationID != "" {
		fmt.Fprintf(&b, " id=%s", n.AutomationID)
	}
	if n.Value != "" {
		fmt.Fprintf(&b, " value=%q", truncate(n.Value, 80))
	}
	fmt.Fprintf(&b, " rect=(%d,%d,%d,%d)", n.Rect.X, n.Rect.Y, n.Rect.W, n.Rect.H)
	if !n.Enabled {
		b.WriteString(" disabled")
	}
	if n.Offscreen {
		b.WriteString(" offscreen")
	}
	if n.Focused {
		b.WriteString(" focused")
	}
	if len(n.Actions) > 0 {
		fmt.Fprintf(&b, " actions=%s", strings.Join(n.Actions, ","))
	}
	return b.String()
}

func formatMatches(matches []Node) string {
	if len(matches) == 0 {
		return "没有匹配元素。"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "匹配到 %d 个元素：\n", len(matches))
	for _, n := range matches {
		b.WriteString(formatNode(n))
		b.WriteByte('\n')
	}
	return strings.TrimRight(b.String(), "\n")
}

func truncate(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}
