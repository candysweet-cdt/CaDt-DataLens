//go:build windows

package main

// main.go：desktop-probe CLI 入口。
// 探针是独立 module，只用于验证 Go 执行器路线，不参与应用构建。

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

func main() {
	setDPIAware()
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	cmd := os.Args[1]
	var err error
	switch cmd {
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
	case "overlay":
		err = runOverlay(os.Args[2:])
	case "bench":
		err = runBench(os.Args[2:])
	case "mcp":
		err = runMCP()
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
  desktop-probe input click --x N --y N [--button left|right]
  desktop-probe input type  --text "你好"
  desktop-probe input scroll [--x N --y N] [--notches -3]
  desktop-probe shot  --out 文件.png [--window 标题子串]
  desktop-probe overlay demo [--seconds 6] [--text "AI CONTROL"]
  desktop-probe bench --window 标题 [--count 20] [--find 名称]
  desktop-probe mcp      # stdio MCP server：Snapshot/Find/Click/Type/Scroll/Screenshot/ListWindows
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
	}
	return fmt.Errorf("未知 input 子命令 %q", argv[0])
}

func runShot(argv []string) error {
	fs := flag.NewFlagSet("shot", flag.ExitOnError)
	out := fs.String("out", "probe-shot.png", "输出 PNG 路径")
	window := fs.String("window", "", "窗口标题子串；空 = 整屏")
	_ = fs.Parse(argv)
	var img *image.RGBA
	var err error
	if strings.TrimSpace(*window) == "" {
		img, err = captureScreen()
	} else {
		win, werr := resolveWindow(*window)
		if werr != nil {
			return werr
		}
		img, err = captureWindow(win.HWND)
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
	if len(argv) < 1 || argv[0] != "demo" {
		return fmt.Errorf("用法：overlay demo [--seconds 6] [--text \"AI CONTROL\"]")
	}
	fs := flag.NewFlagSet("overlay demo", flag.ExitOnError)
	seconds := fs.Float64("seconds", 6, "演示时长（秒）")
	text := fs.String("text", "AI CONTROL", "HUD 文案")
	_ = fs.Parse(argv[1:])
	return runOverlayDemo(*seconds, *text)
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
