//go:build windows

package engine

// P6/P7 契约：引用只允许身份一致的控件延续，分页不越界，动作参数整批预校验。
import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestProbeRefs(t *testing.T) {
	now := time.Now()
	win := windowInfo{HWND: 1, PID: 2, Title: "A"}
	n := Node{runtimeID: "12/", Name: "确定", Role: "button", HWND: 3, Enabled: true, Rect: Rect{W: 50, H: 20}}
	var b refBook
	key := b.bind(win, []Node{n}, now)[0]
	if key == "" {
		t.Fatal("未发引用")
	}
	n.Rect.X = 55
	win.Rect.Left = 5
	if got := b.bind(win, []Node{n}, now)[0]; got != key {
		t.Fatal("移动时不应丢失身份")
	}
	for _, tc := range []struct {
		w     windowInfo
		at    time.Time
		valid bool
	}{
		{win, now, true}, {win, now.Add(refLifetime), false},
		{windowInfo{HWND: 1, PID: 3, Title: "A"}, now, false},
		{windowInfo{HWND: 2, PID: 2, Title: "A"}, now, false},
		{windowInfo{HWND: 1, PID: 2, Title: "B"}, now, false},
	} {
		_, err := b.lookup(tc.w, key, tc.at)
		if (err == nil) != tc.valid {
			t.Error(tc)
		}
	}
	n.Name = "取消"
	if next := b.bind(win, []Node{n}, now)[0]; next == "" || next == key {
		t.Fatal("改名未失效")
	}
	if _, err := b.lookup(win, key, now); err == nil {
		t.Fatal("旧引用仍可用")
	}
	for _, k := range b.bind(win, []Node{n, n}, now) {
		if k != "" {
			t.Fatal("身份重复")
		}
	}
	n.ItemStatus = "protected"
	if b.bind(win, []Node{n}, now)[0] != "" {
		t.Fatal("受保护控件不应签发引用")
	}
}

func TestProbeObserve(t *testing.T) {
	rows := compactRows([]Node{{Role: "edit", ItemStatus: "protected", Name: "secret", Value: "secret", Enabled: true, Rect: Rect{W: 3, H: 3}}}, []string{"e1"}, "form", "")
	// 受保护输入框不带名称和值，也不签发引用；行尾的序号供 Type(secret=…, protected=序号) 定位。
	if len(rows) != 1 || rows[0] != "- edit protected #1" {
		t.Fatal(rows)
	}
	o := observation{header: strings.Repeat("中", 125), lines: []string{strings.Repeat("长", 555), "next", strings.Repeat("a", 300)}}
	for o.offset < len(o.lines) {
		start := o.offset
		got := o.page(256).Content[0].Text
		if !utf8.ValidString(got) || utf8.RuneCountInString(got) > 256 || start >= o.offset || (o.cursor == "") != (o.offset == len(o.lines)) {
			t.Fatal(got)
		}
	}
	s := probeServer{}
	for _, args := range []map[string]any{{"budget": 255}, {"cursor": "old"}, {"max_age_ms": 4000}, {"intent": "bad"}, {"unknown": true}} {
		if !s.toolObserve(args).IsError || s.uia != nil {
			t.Fatal(args)
		}
	}
}

func TestObserveTooltipAndAutomationName(t *testing.T) {
	n := Node{Role: "button", Enabled: true, Rect: Rect{W: 20, H: 20}, HelpText: "按近期活动排序", AutomationID: "btnSort"}
	rows := compactRows([]Node{n}, []string{"e1"}, "auto", "")
	if len(rows) != 1 || !strings.Contains(rows[0], `tooltip="按近期活动排序"`) || !strings.Contains(rows[0], "id=btnSort") {
		t.Fatal(rows)
	}
	// 有名称时不重复输出 tooltip / 自动化名。
	n.Name, n.HelpText = "排序", ""
	rows = compactRows([]Node{n}, []string{"e1"}, "auto", "")
	if len(rows) != 1 || strings.Contains(rows[0], "tooltip=") || strings.Contains(rows[0], "id=btnSort") {
		t.Fatal(rows)
	}
	// 受保护输入框不泄露 tooltip / 自动化名。
	p := Node{Role: "edit", ItemStatus: "protected", Password: true, HelpText: "密码", AutomationID: "pwd", Enabled: true, Rect: Rect{W: 10, H: 10}}
	rows = compactRows([]Node{p}, []string{"e1"}, "form", "")
	if len(rows) != 1 || rows[0] != "- edit protected #1" {
		t.Fatal(rows)
	}
}

func TestProbeSemantic(t *testing.T) {
	for _, tc := range []struct{ action, role, condition string }{
		{"invoke", "button", ""}, {"set_value", "edit", "value_equals"}, {"select", "listitem", "selected"},
		{"expand", "treeitem", "expanded"}, {"collapse", "combobox", "collapsed"},
		{"check", "checkbox", "checked"}, {"uncheck", "checkbox", "unchecked"},
	} {
		m := map[string]any{"ref": "e1", "action": tc.action}
		if tc.action == "set_value" {
			m["text"] = ""
		}
		step, err := parseStep(m)
		if err != nil || step.condition != tc.condition || !step.supports(tc.role) || step.supports("text") {
			t.Fatal(tc, err)
		}
	}
	for _, m := range []map[string]any{
		{"action": "invoke", "query": "ok", "ref": "e1"}, {"action": "toggle", "ref": "e1"},
		{"action": "verify", "ref": "e1", "condition": "value_equals"},
		{"action": "verify", "ref": "e1", "condition": "anything"},
		{"action": "invoke", "ref": "e1", "text": ""}, {"action": "check", "ref": "e1", "verify": true},
		{"action": "set_value", "ref": "e1", "text": "a\x00b"},
	} {
		if _, err := parseStep(m); err == nil {
			t.Error(m)
		}
	}
	if !new(probeServer).toolSemantic(map[string]any{"action": "invoke", "ref": "e1"}, true).IsError {
		t.Fatal("Verify 不能修改控件")
	}
}
