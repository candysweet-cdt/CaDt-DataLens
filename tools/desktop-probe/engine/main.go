//go:build windows

package engine

// main.go：desktop-probe CLI 入口。
// 仅探针入口使用诊断命令，产品 Worker 只能进入受限的 stdio 入口。

import (
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"os"
	"sort"
	"strings"
	"time"
)

func ProbeCLI() {
	setDPIAware()
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	cmd := os.Args[1]
	var err error
	switch cmd {
	case "--desktop-worker":
		err = RunDesktopWorker()
	case "list-windows":
		err = runListWindows()
	case "tree":
		err = runTree(os.Args[2:])
	case "find":
		err = runFind(os.Args[2:])
	case "input":
		err = runInput(os.Args[2:])
	case "shot":
		err = runShot(os.Args[2:])
	case "displays":
		err = runDisplays(os.Args[2:])
	case "shortcut":
		err = runShortcut(os.Args[2:])
	case "wait":
		err = runWait(os.Args[2:])
	case "waitfor":
		err = runWaitFor(os.Args[2:])
	case "clipboard":
		err = runClipboard(os.Args[2:])
	case "app":
		err = runApp(os.Args[2:])
	case "multiselect":
		err = runMultiSelect(os.Args[2:])
	case "multiedit":
		err = runMultiEdit(os.Args[2:])
	case "overlay":
		err = runOverlay(os.Args[2:])
	case "bench":
		err = runBench(os.Args[2:])
	case "mcp":
		err = runMCPCommand(os.Args[2:])
	case "help", "-h", "--help":
		usage()
	default:
		err = fmt.Errorf("未知子命令 %q", cmd)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "desktop-probe:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Print(`desktop-probe：Go 桌面执行器可行性探针（Windows-only）

用法:
  desktop-probe list-windows
  desktop-probe tree  [--window 标题子串] [--depth 14] [--max 400] [--offscreen] [--json]
  desktop-probe find  --name 名称 [--window 标题] [--exact] [--role button] [--action list|click|invoke|value|toggle|expand|select] [--value 文本]
  desktop-probe input move  --x N --y N
  desktop-probe input click --x N --y N [--button left|right|middle]
  desktop-probe input type  --text "你好"
  desktop-probe input scroll [--x N --y N] [--notches -3]
  desktop-probe input drag  --x1 N --y1 N --x2 N --y2 N [--duration 0.5]
  desktop-probe shot  --out 文件.png [--window 标题子串] [--annotate]
  desktop-probe displays [--json]
  desktop-probe shortcut --keys "ctrl+shift+s"
  desktop-probe wait --seconds 1
  desktop-probe waitfor --condition active_window --window-name "记事本" [--timeout 10]
  desktop-probe clipboard get | clipboard set --text "..."
  desktop-probe app launch --name "记事本" | app switch --name "..." | app resize --name "..." [--loc x,y] [--size w,h]
  desktop-probe multiselect --locs "100,200;300,400" [--no-ctrl]
  desktop-probe multiedit --entries '[[100,200,"hi"]]'
  desktop-probe overlay demo [--seconds 6] [--text "AI CONTROL"]
  desktop-probe overlay control [--seconds 10] [--text "AI 正在控制你的电脑"] [--show-in-capture]
  desktop-probe overlay cursor --out 文件.png  # 导出虚拟鼠标图（检查样式用）
  desktop-probe bench --window 标题 [--count 20] [--find 名称]
  desktop-probe mcp [--overlay] [--overlay-text "..."] [--show-in-capture]  # stdio MCP server，16 个工具
`)
}

func runListWindows() error {
	list := listWindows()
	if len(list) == 0 {
		fmt.Println("（没有可见顶层窗口）")
		return nil
	}
	for i, w := range list {
		fmt.Printf("[%d] hwnd=0x%x pid=%d rect=(%d,%d,%d,%d) %q\n",
			i, w.HWND, w.PID, w.Rect.Left, w.Rect.Top, w.Rect.width(), w.Rect.height(), w.Title)
	}
	return nil
}

func runTree(argv []string) error {
	fs := flag.NewFlagSet("tree", flag.ExitOnError)
	window := fs.String("window", "", "窗口标题子串；空 = 前台窗口")
	depth := fs.Int("depth", 14, "最大深度")
	max := fs.Int("max", 400, "最大节点数")
	offscreen := fs.Bool("offscreen", false, "包含 offscreen 元素")
	actions := fs.Bool("actions", false, "逐节点探测 Pattern（慢；默认关，与 wheel 对齐）")
	asJSON := fs.Bool("json", false, "输出 JSON")
	_ = fs.Parse(argv)

	win, err := resolveWindow(*window)
	if err != nil {
		return err
	}
	c, err := newUIAClient()
	if err != nil {
		return err
	}
	started := time.Now()
	snap, err := c.snapshot(win.HWND, walkOpts{MaxDepth: *depth, MaxNodes: *max, Actions: *actions}, *offscreen)
	if err != nil {
		return err
	}
	elapsed := time.Since(started)
	if *asJSON {
		return printJSON(map[string]any{
			"window":   win.Title,
			"hwnd":     fmt.Sprintf("0x%x", win.HWND),
			"nodes":    snap.Nodes,
			"visited":  snap.Visited,
			"stop":     snap.Stop,
			"took_ms":  snap.TookMS,
			"total_ms": elapsed.Milliseconds(),
		})
	}
	fmt.Println(formatSnapshot(snap, win.Title))
	fmt.Printf("\n-- visited=%d nodes=%d stop=%q took_ms=%d total_ms=%d\n",
		snap.Visited, len(snap.Nodes), snap.Stop, snap.TookMS, elapsed.Milliseconds())
	return nil
}

func runFind(argv []string) error {
	fs := flag.NewFlagSet("find", flag.ExitOnError)
	window := fs.String("window", "", "窗口标题子串")
	name := fs.String("name", "", "控件名称")
	exact := fs.Bool("exact", false, "全名精确匹配")
	role := fs.String("role", "", "控件类型过滤")
	action := fs.String("action", "list", "list|click|invoke|value|toggle|expand|select")
	value := fs.String("value", "", "action=value 时的文本")
	_ = fs.Parse(argv)
	if strings.TrimSpace(*name) == "" {
		return fmt.Errorf("--name 不能为空")
	}
	win, err := resolveWindow(*window)
	if err != nil {
		return err
	}
	c, err := newUIAClient()
	if err != nil {
		return err
	}
	f := findOpts{Name: *name, Exact: *exact, Role: *role}
	switch strings.ToLower(*action) {
	case "list":
		matches, snap, err := c.find(win.HWND, walkOpts{}, f)
		if err != nil {
			return err
		}
		fmt.Println(formatMatches(matches))
		fmt.Printf("\n-- visited=%d took_ms=%d\n", snap.Visited, snap.TookMS)
	case "click":
		matches, _, err := c.find(win.HWND, walkOpts{}, f)
		if err != nil {
			return err
		}
		if len(matches) != 1 {
			return fmt.Errorf("匹配不唯一或不存在：%d 个\n%s", len(matches), formatMatches(matches))
		}
		x, y := matches[0].Rect.Center()
		if err := mouseClick(x, y, "left"); err != nil {
			return err
		}
		fmt.Printf("已点击 %s（%d,%d）\n", formatNode(matches[0]), x, y)
	default:
		target, err := c.actByFind(win.HWND, walkOpts{}, f, *action, *value)
		if err != nil {
			return err
		}
		fmt.Printf("已执行 %s：%s\n", *action, formatNode(target))
	}
	return nil
}

func runInput(argv []string) error {
	if len(argv) < 1 {
		return fmt.Errorf("用法：input move|click|type|scroll ...")
	}
	switch argv[0] {
	case "move":
		fs := flag.NewFlagSet("input move", flag.ExitOnError)
		x := fs.Int("x", 0, "X")
		y := fs.Int("y", 0, "Y")
		_ = fs.Parse(argv[1:])
		return mouseMoveTo(int32(*x), int32(*y))
	case "click":
		fs := flag.NewFlagSet("input click", flag.ExitOnError)
		x := fs.Int("x", 0, "X")
		y := fs.Int("y", 0, "Y")
		button := fs.String("button", "left", "left|right")
		_ = fs.Parse(argv[1:])
		return mouseClick(int32(*x), int32(*y), *button)
	case "type":
		fs := flag.NewFlagSet("input type", flag.ExitOnError)
		text := fs.String("text", "", "文本")
		_ = fs.Parse(argv[1:])
		if *text == "" {
			return fmt.Errorf("--text 不能为空")
		}
		return typeText(*text)
	case "scroll":
		fs := flag.NewFlagSet("input scroll", flag.ExitOnError)
		x := fs.Int("x", 0, "X（可选）")
		y := fs.Int("y", 0, "Y（可选）")
		notches := fs.Int("notches", -3, "滚轮格数，正数向上")
		_ = fs.Parse(argv[1:])
		return mouseScroll(int32(*x), int32(*y), *notches)
	case "drag":
		fs := flag.NewFlagSet("input drag", flag.ExitOnError)
		x1 := fs.Int("x1", 0, "起点 X")
		y1 := fs.Int("y1", 0, "起点 Y")
		x2 := fs.Int("x2", 0, "终点 X")
		y2 := fs.Int("y2", 0, "终点 Y")
		duration := fs.Float64("duration", 0, "拖拽时长秒（0 = 按距离自适应）")
		_ = fs.Parse(argv[1:])
		return mouseDrag(int32(*x1), int32(*y1), int32(*x2), int32(*y2), *duration)
	}
	return fmt.Errorf("未知 input 子命令 %q", argv[0])
}

func runShot(argv []string) error {
	fs := flag.NewFlagSet("shot", flag.ExitOnError)
	out := fs.String("out", "probe-shot.png", "输出 PNG 路径")
	window := fs.String("window", "", "窗口标题子串；空 = 整屏")
	annotate := fs.Bool("annotate", false, "给可交互元素画编号框（需要 --window）")
	_ = fs.Parse(argv)
	var img *image.RGBA
	var err error
	if strings.TrimSpace(*window) == "" {
		if *annotate {
			fmt.Println("提示：--annotate 需要 --window，已输出普通截图")
		}
		img, err = captureScreen()
	} else {
		win, werr := resolveWindow(*window)
		if werr != nil {
			return werr
		}
		if *annotate {
			c, cerr := newUIAClient()
			if cerr != nil {
				return cerr
			}
			snap, serr := c.snapshot(win.HWND, walkOpts{MaxDepth: 14, MaxNodes: 400}, false)
			if serr != nil {
				return serr
			}
			var origin rect
			img, origin, err = captureWindowRect(win.HWND)
			if err == nil {
				drawn := annotateNodes(img, snap.Nodes, origin.Left, origin.Top)
				fmt.Printf("已标注 %d 个交互元素（共 %d 个节点）\n", drawn, len(snap.Nodes))
			}
		} else {
			img, err = captureWindow(win.HWND)
		}
	}
	if err != nil {
		return err
	}
	if err := savePNG(img, *out); err != nil {
		return err
	}
	fmt.Printf("已保存 %s（%dx%d）\n", *out, img.Bounds().Dx(), img.Bounds().Dy())
	return nil
}

func runOverlay(argv []string) error {
	if len(argv) < 1 {
		return fmt.Errorf("用法：overlay demo|control ...")
	}
	switch argv[0] {
	case "demo":
		fs := flag.NewFlagSet("overlay demo", flag.ExitOnError)
		seconds := fs.Float64("seconds", 6, "演示时长（秒）")
		text := fs.String("text", "AI CONTROL", "HUD 文案")
		_ = fs.Parse(argv[1:])
		return runOverlayDemo(*seconds, *text)
	case "control":
		fs := flag.NewFlagSet("overlay control", flag.ExitOnError)
		seconds := fs.Float64("seconds", 10, "运行秒数；<=0 直到 Ctrl+C")
		text := fs.String("text", "AI 正在控制你的电脑", "HUD 文案")
		showInCapture := fs.Bool("show-in-capture", false, "调试：让截图包含反馈层")
		_ = fs.Parse(argv[1:])
		return runOverlayControl(*seconds, *text, *showInCapture)
	case "cursor":
		fs := flag.NewFlagSet("overlay cursor", flag.ExitOnError)
		out := fs.String("out", "cursor.png", "输出 PNG")
		_ = fs.Parse(argv[1:])
		img := cursorImage()
		if err := savePNG(img, *out); err != nil {
			return err
		}
		fmt.Printf("已保存 %s\n", *out)
		return nil
	}
	return fmt.Errorf("未知 overlay 子命令 %q", argv[0])
}

func runBench(argv []string) error {
	fs := flag.NewFlagSet("bench", flag.ExitOnError)
	window := fs.String("window", "", "窗口标题子串")
	count := fs.Int("count", 20, "测量次数")
	findName := fs.String("find", "", "额外测 Find 的名称（可选）")
	findExact := fs.Bool("exact", false, "Find 使用全名精确匹配")
	findAll := fs.Bool("findall", false, "Find 走 UIA 条件查找（默认缓存遍历）")
	depth := fs.Int("depth", 14, "最大深度")
	maxNodes := fs.Int("max", 400, "最大节点数")
	actions := fs.Bool("actions", false, "逐节点探测 Pattern（慢；默认关）")
	_ = fs.Parse(argv)
	win, err := resolveWindow(*window)
	if err != nil {
		return err
	}
	c, err := newUIAClient()
	if err != nil {
		return err
	}
	opts := walkOpts{MaxDepth: *depth, MaxNodes: *maxNodes, Actions: *actions}
	// 预热：UIA 首次调用会把 provider 与 COM 缓存拉起来，不计入测量。
	if _, err := c.snapshot(win.HWND, opts, false); err != nil {
		return fmt.Errorf("预热 Snapshot 失败：%w", err)
	}
	c.resetCacheStats()
	durations := make([]time.Duration, 0, *count)
	var visited, nodes int
	var profile map[string]int64
	for i := 0; i < *count; i++ {
		started := time.Now()
		snap, err := c.snapshot(win.HWND, opts, false)
		if err != nil {
			return fmt.Errorf("第 %d 次 Snapshot 失败：%w", i+1, err)
		}
		durations = append(durations, time.Since(started))
		visited, nodes = snap.Visited, len(snap.Nodes)
		profile = snap.ProfileMS
	}
	var findDurations []time.Duration
	var matches int
	findMode := ""
	if strings.TrimSpace(*findName) != "" {
		if _, _, err := c.find(win.HWND, opts, findOpts{Name: *findName, Exact: *findExact, UseFindAll: *findAll}); err != nil {
			return fmt.Errorf("预热 Find 失败：%w", err)
		}
		for i := 0; i < *count; i++ {
			started := time.Now()
			m, snap, err := c.find(win.HWND, opts, findOpts{Name: *findName, Exact: *findExact, UseFindAll: *findAll})
			if err != nil {
				return fmt.Errorf("第 %d 次 Find 失败：%w", i+1, err)
			}
			findDurations = append(findDurations, time.Since(started))
			matches = len(m)
			if snap.FindAll {
				findMode = "uia-findall"
			} else {
				findMode = "traversal"
			}
		}
	}
	report := map[string]any{
		"window":  win.Title,
		"count":   *count,
		"visited": visited,
		"nodes":   nodes,
		"snapshot_ms": map[string]any{
			"p50": msOf(percentile(durations, 0.50)),
			"p95": msOf(percentile(durations, 0.95)),
		},
	}
	hits, misses := c.cacheStats()
	report["cache"] = map[string]any{"hits": hits, "misses": misses}
	if profile != nil {
		report["profile_ms"] = profile
	}
	if len(findDurations) > 0 {
		report["find"] = *findName
		report["find_mode"] = findMode
		report["matches"] = matches
		report["find_ms"] = map[string]any{
			"p50": msOf(percentile(findDurations, 0.50)),
			"p95": msOf(percentile(findDurations, 0.95)),
		}
	}
	return printJSON(report)
}

func percentile(values []time.Duration, p float64) time.Duration {
	if len(values) == 0 {
		return 0
	}
	sorted := append([]time.Duration(nil), values...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	idx := int(float64(len(sorted)-1) * p)
	return sorted[idx]
}

func msOf(d time.Duration) float64 {
	return float64(d.Microseconds()) / 1000.0
}

func printJSON(v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	fmt.Println(string(raw))
	return nil
}
