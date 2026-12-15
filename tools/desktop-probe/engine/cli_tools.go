//go:build windows

package engine

// cli_tools.go：新增工具的 CLI 入口（便于手工冒烟，MCP 之外的第二通道）。

import (
	"encoding/json"
	"flag"
	"fmt"
	"strconv"
	"strings"
)

func runDisplays(argv []string) error {
	fs := flag.NewFlagSet("displays", flag.ExitOnError)
	asJSON := fs.Bool("json", true, "输出 JSON（默认）")
	_ = fs.Parse(argv)
	list := displays()
	if *asJSON {
		text, err := displaysJSON()
		if err != nil {
			return err
		}
		fmt.Println(text)
		return nil
	}
	for _, d := range list {
		fmt.Printf("[%d] %s primary=%v %s %dx%d dpi=%v scale=%v orientation=%s\n",
			d.Index, d.Device, d.Primary, d.Resolution,
			d.Bounds.Width, d.Bounds.Height, d.EffectiveDPI, d.Scale, d.Orientation)
	}
	return nil
}

func runShortcut(argv []string) error {
	fs := flag.NewFlagSet("shortcut", flag.ExitOnError)
	keys := fs.String("keys", "", "快捷键，如 ctrl+shift+s")
	_ = fs.Parse(argv)
	if strings.TrimSpace(*keys) == "" {
		return fmt.Errorf("--keys 不能为空")
	}
	if err := sendKeyChord(*keys); err != nil {
		return err
	}
	fmt.Printf("已按键 %s\n", *keys)
	return nil
}

func runWait(argv []string) error {
	fs := flag.NewFlagSet("wait", flag.ExitOnError)
	seconds := fs.Int("seconds", 1, "等待秒数")
	_ = fs.Parse(argv)
	if err := waitSeconds(*seconds); err != nil {
		return err
	}
	fmt.Printf("已等待 %d 秒\n", *seconds)
	return nil
}

func runWaitFor(argv []string) error {
	fs := flag.NewFlagSet("waitfor", flag.ExitOnError)
	condition := fs.String("condition", "", "text_exists|active_window|element_exists|element_enabled|focused_element")
	text := fs.String("text", "", "要匹配的文本/元素名")
	windowName := fs.String("window-name", "", "窗口标题子串")
	timeout := fs.Float64("timeout", 10, "超时秒数")
	interval := fs.Float64("interval", 0.25, "轮询间隔秒数")
	_ = fs.Parse(argv)
	c, err := newUIAClient()
	if err != nil {
		return err
	}
	message, err := c.waitFor(waitForOpts{
		Condition:  *condition,
		Text:       *text,
		WindowName: *windowName,
		Timeout:    *timeout,
		Interval:   *interval,
	})
	if err != nil {
		return err
	}
	fmt.Println(message)
	return nil
}

func runClipboard(argv []string) error {
	if len(argv) < 1 {
		return fmt.Errorf("用法：clipboard get | clipboard set --text \"...\"")
	}
	switch argv[0] {
	case "get":
		text, ok, err := clipboardGetText()
		if err != nil {
			return err
		}
		if !ok {
			fmt.Println("（剪贴板为空或不是文本）")
			return nil
		}
		fmt.Println(text)
		return nil
	case "set":
		fs := flag.NewFlagSet("clipboard set", flag.ExitOnError)
		text := fs.String("text", "", "要写入的文本")
		_ = fs.Parse(argv[1:])
		if err := clipboardSetText(*text); err != nil {
			return err
		}
		fmt.Printf("已写入剪贴板（%d 字符）\n", len(*text))
		return nil
	}
	return fmt.Errorf("未知 clipboard 子命令 %q", argv[0])
}

func runApp(argv []string) error {
	if len(argv) < 1 {
		return fmt.Errorf("用法：app launch|launch-executable|resize|switch ...")
	}
	switch argv[0] {
	case "launch":
		fs := flag.NewFlagSet("app launch", flag.ExitOnError)
		name := fs.String("name", "", "开始菜单应用名")
		_ = fs.Parse(argv[1:])
		message, err := launchApp(*name, false)
		if err != nil {
			return err
		}
		fmt.Println(message)
		return nil
	case "launch-executable":
		fs := flag.NewFlagSet("app launch-executable", flag.ExitOnError)
		exe := fs.String("exe", "", "可执行文件路径")
		args := fs.String("args", "", "逗号分隔的参数（可空）")
		cwd := fs.String("cwd", "", "工作目录（可空）")
		_ = fs.Parse(argv[1:])
		var list []string
		if strings.TrimSpace(*args) != "" {
			for _, part := range strings.Split(*args, ",") {
				list = append(list, strings.TrimSpace(part))
			}
		}
		message, err := launchExecutable(*exe, list, *cwd, false)
		if err != nil {
			return err
		}
		fmt.Println(message)
		return nil
	case "resize":
		fs := flag.NewFlagSet("app resize", flag.ExitOnError)
		name := fs.String("name", "", "窗口标题子串；空 = 前台窗口")
		loc := fs.String("loc", "", "新位置 x,y（可空）")
		size := fs.String("size", "", "新尺寸 w,h（可空）")
		_ = fs.Parse(argv[1:])
		locPair, err := parsePair(*loc)
		if err != nil {
			return err
		}
		sizePair, err := parsePair(*size)
		if err != nil {
			return err
		}
		message, err := resizeApp(*name, locPair, sizePair)
		if err != nil {
			return err
		}
		fmt.Println(message)
		return nil
	case "switch":
		fs := flag.NewFlagSet("app switch", flag.ExitOnError)
		name := fs.String("name", "", "窗口标题子串")
		_ = fs.Parse(argv[1:])
		message, err := switchApp(*name)
		if err != nil {
			return err
		}
		fmt.Println(message)
		return nil
	}
	return fmt.Errorf("未知 app 子命令 %q", argv[0])
}

func parsePair(value string) ([]int, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	parts := strings.Split(value, ",")
	if len(parts) != 2 {
		return nil, fmt.Errorf("需要 x,y 两个整数，得到 %q", value)
	}
	out := make([]int, 2)
	for i, part := range parts {
		n, err := strconv.Atoi(strings.TrimSpace(part))
		if err != nil {
			return nil, fmt.Errorf("不是整数：%q", part)
		}
		out[i] = n
	}
	return out, nil
}

func runMultiSelect(argv []string) error {
	fs := flag.NewFlagSet("multiselect", flag.ExitOnError)
	locs := fs.String("locs", "", "坐标对，分号分隔：x,y;x,y")
	noCtrl := fs.Bool("no-ctrl", false, "不按 Ctrl（默认按住）")
	_ = fs.Parse(argv)
	points, err := parsePoints(*locs)
	if err != nil {
		return err
	}
	if len(points) == 0 {
		return fmt.Errorf("--locs 不能为空")
	}
	if err := multiSelect(points, !*noCtrl); err != nil {
		return err
	}
	fmt.Printf("已多选 %d 个点\n", len(points))
	return nil
}

func parsePoints(value string) ([]screenPoint, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	var out []screenPoint
	for _, group := range strings.Split(value, ";") {
		pair, err := parsePair(group)
		if err != nil || pair == nil {
			return nil, fmt.Errorf("坐标对无效：%q", group)
		}
		out = append(out, screenPoint{x: int32(pair[0]), y: int32(pair[1])})
	}
	return out, nil
}

func runMultiEdit(argv []string) error {
	fs := flag.NewFlagSet("multiedit", flag.ExitOnError)
	entriesJSON := fs.String("entries", "", `条目数组：[[x,y,"text"],...]`)
	_ = fs.Parse(argv)
	if strings.TrimSpace(*entriesJSON) == "" {
		return fmt.Errorf("--entries 不能为空")
	}
	var raw [][]any
	if err := json.Unmarshal([]byte(*entriesJSON), &raw); err != nil {
		return fmt.Errorf("--entries 不是合法 JSON：%v", err)
	}
	entries := make([]editPoint, 0, len(raw))
	for i, item := range raw {
		if len(item) != 3 {
			return fmt.Errorf("entries[%d] 必须是 [x,y,text]", i)
		}
		x, ok1 := toInt(item[0])
		y, ok2 := toInt(item[1])
		text, ok3 := item[2].(string)
		if !ok1 || !ok2 || !ok3 {
			return fmt.Errorf("entries[%d] 必须是 [整数,整数,字符串]", i)
		}
		entries = append(entries, editPoint{x: int32(x), y: int32(y), text: text})
	}
	if err := multiEdit(entries); err != nil {
		return err
	}
	fmt.Printf("已批量输入 %d 个字段\n", len(entries))
	return nil
}
