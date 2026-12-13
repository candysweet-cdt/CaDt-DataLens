//go:build windows

package engine

// locate_test.go：落点定位、截图换算、参数归一化、导航与等待的纯逻辑。不连接 UIA，不占桌面。

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestLocateByTail(t *testing.T) {
	book := refBook{refs: map[string]Node{
		"e443685305140": {Role: "menuitem", Name: "APP管理"},
		"e443685309812": {Role: "button", Name: "确定"},
	}}
	for _, tc := range []struct {
		digits string
		key    string
	}{{"5140", "e443685305140"}, {"685305140", "e443685305140"}, {"140", ""}, {"9812", "e443685309812"}, {"0000", ""}, {"7777", ""}} {
		key, ok := book.byTail(tc.digits)
		if key != tc.key || ok != (tc.key != "") {
			t.Errorf("%s -> %q %v", tc.digits, key, ok)
		}
	}
	book.refs["e100000005140"] = Node{}
	if _, ok := book.byTail("5140"); ok {
		t.Fatal("对上两个引用时不能猜")
	}
}

func TestLocateArguments(t *testing.T) {
	s := &probeServer{}
	if _, ok, err := s.locate(map[string]any{}); ok || err != nil {
		t.Fatal("没有落点参数时应返回空", err)
	}
	if _, _, err := s.locate(map[string]any{"loc": []any{1.0, 2.0}, "label": 3.0}); err == nil || !strings.Contains(err.Error(), "只能提供一个") {
		t.Fatal("多种写法同时给出应报错", err)
	}
	at, ok, err := s.locate(map[string]any{"loc": []any{10.0, 20.0}})
	if !ok || err != nil || at.kind != "loc" || at.x != 10 || at.y != 20 {
		t.Fatal(at, err)
	}
	// 不是截图编号、也对不上引用：给出明确指引，不猜。
	_, _, err = s.locate(map[string]any{"label": 99999.0})
	if err == nil || !strings.Contains(err.Error(), "请传 ref=") || classifyError(err.Error()) != "stale_ref" {
		t.Fatal(err)
	}
	if _, _, err := s.locate(map[string]any{"image_loc": []any{1.0, 1.0}}); err == nil || !strings.Contains(err.Error(), "没有可对应的截图") {
		t.Fatal(err)
	}
	if _, ok, _ := s.locate(map[string]any{"x": 5.0}); ok {
		t.Fatal("只有 x 不构成落点")
	}
}

func TestShotPointConversion(t *testing.T) {
	var book shotBook
	for i := 0; i < 5; i++ {
		book.add(100, 50, 0, 0, 1)
	}
	if len(book.items) != shotMemory {
		t.Fatal("只应记住最近几张")
	}
	if _, ok := book.get(1); ok {
		t.Fatal("过早的截图不该再被引用")
	}
	if g, ok := book.get(0); !ok || g.id != 5 {
		t.Fatal("取最新一张失败")
	}
	// 实测场景：原图 2582×1390、原点 (-11,-11)，模型看到的是缩到 2048×1103 的图。
	shot := shotGeometry{id: 1, w: 2582, h: 1390, left: -11, top: -11}
	p, err := imagePointToScreen(shot, screenPoint{930, 628}, [2]int32{2048, 1103})
	if err != nil || p.x != 1162 || p.y != 781 {
		t.Fatal(p, err)
	}
	// 尺寸没变：原样加上原点。
	p, err = imagePointToScreen(shot, screenPoint{930, 628}, [2]int32{2582, 1390})
	if err != nil || p.x != 919 || p.y != 617 {
		t.Fatal(p, err)
	}
	for _, tc := range []struct {
		point screenPoint
		view  [2]int32
	}{
		{screenPoint{2048, 10}, [2]int32{2048, 1103}}, // 越界
		{screenPoint{10, 10}, [2]int32{100, 100}},     // 缩放比例离谱
		{screenPoint{10, 10}, [2]int32{2048, 600}},    // 宽高比例不一致
		{screenPoint{10, 10}, [2]int32{0, 100}},       // 尺寸非法
	} {
		if _, err := imagePointToScreen(shot, tc.point, tc.view); err == nil {
			t.Errorf("%v %v 应当拒绝", tc.point, tc.view)
		}
	}
}

func TestNormalizeArgs(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
		want string
	}{
		{"Click", `{"x":520,"y":340,"after":"document_ready"}`, `{"after":{"wait":"document_ready"},"loc":[520,340]}`},
		{"Type", `{"text":123456,"query":"验证码","CLEAR":"true"}`, `{"CLEAR":"true","query":"验证码","text":"123456"}`},
		{"Click", `{"after":"{\"wait\":\"ui_stable\"}"}`, `{"after":{"wait":"ui_stable"}}`},
		{"Click", `{"after":"auto"}`, `{"after":"auto"}`},
		{"Batch", `{"window":"x","actions":[{"action":"INVOKE","ref":"e1"}],"after":"changes"}`, `{"actions":[{"action":"invoke","ref":"e1"}],"after":"changes","window":"x"}`},
		{"WaitFor", `{"any_of":[{"condition":"TEXT_EXISTS","text":"a"}]}`, `{"any_of":[{"condition":"text_exists","text":"a"}],"condition":"any_of"}`},
		{"Click", `{"x":1.0,"y":2.0,"label":3.0}`, `{"label":3,"x":1,"y":2}`},
		{"Type", `{"text":"a","clear":"TRUE"}`, `{"clear":true,"text":"a"}`},
	} {
		var args map[string]any
		if json.Unmarshal([]byte(tc.raw), &args) != nil {
			t.Fatal(tc.raw)
		}
		normalizeArgs(tc.name, args)
		got, _ := json.Marshal(args)
		if string(got) != tc.want {
			t.Errorf("%s %s:\n得到 %s\n应为 %s", tc.name, tc.raw, got, tc.want)
		}
	}
	if exampleFor("WaitFor", "condition 必须是 …") == "" || exampleFor("Click", "未知 after 字段 x") != afterExample {
		t.Fatal("示例缺失")
	}
}

func TestNavigateRules(t *testing.T) {
	for url, ok := range map[string]bool{
		"https://example.com": true, "http://10.0.0.1:8080/admin?a=1#b": true, "HTTPS://例子.测试/路径": true,
		"example.com": false, "javascript:alert(1)": false, "file:///C:/Windows/win.ini": false, "chrome://settings": false,
		"http://": false, "https://exa mple.com": false, "https://user@example.com": true, "": false, "https://[::1]/x": true,
	} {
		if webURL(url) != ok {
			t.Errorf("webURL(%q) 应为 %v", url, ok)
		}
	}
	for name, exe := range map[string]string{"Chrome": "chrome.exe", "chrome.exe": "chrome.exe", "谷歌浏览器": "chrome.exe", "Edge": "msedge.exe", "记事本": "notepad.exe"} {
		if got, _ := resolveAppAlias(name); got != exe {
			t.Errorf("%s -> %q", name, got)
		}
	}
	if exe, full := resolveAppAlias("某个自定义应用"); exe != "" || len(full) > 0 {
		t.Fatal("不是别名时不应展开")
	}
	if !addressMatches("https://example.com/login", "https://example.com/login") || !addressMatches("example.com/login", "https://example.com/login") || !addressMatches("https://www.example.com/x", "example.com") {
		t.Fatal("等价的地址写法应视为一致")
	}
	if addressMatches("https://other.example.org/", "https://example.com/") || addressMatches("nope", "example.com") {
		t.Fatal("主机不同不能视为一致")
	}
	if hostOf("https://user:pw@Example.com:8443/a?b") != "example.com" {
		t.Fatal(hostOf("https://user:pw@Example.com:8443/a?b"))
	}
	for title, internal := range map[string]bool{
		"新标签页 - Google Chrome": true, "New Tab - Microsoft Edge": true, "about:blank - Mozilla Firefox": true, "Google Chrome": true, "": true,
		"错误日志 - 智慧羊场管理系统 - Google Chrome": false, "Chrome 应用商店 - Google Chrome": false,
	} {
		if internalPageTitle(title) != internal {
			t.Errorf("internalPageTitle(%q) 应为 %v", title, internal)
		}
	}
}

func TestTitleWaitCondition(t *testing.T) {
	if cond, err := normalizeWaitCondition(" Title "); err != nil || cond != "title_contains" {
		t.Fatal(cond, err)
	}
	if _, err := validateWaitFor(waitForOpts{Condition: "title_contains", Timeout: 2, Interval: .2}); err == nil {
		t.Fatal("缺少标题文字应报错")
	}
	if _, err := validateWaitFor(waitForOpts{Condition: "title_contains", Text: "首页", Timeout: 2, Interval: .2}); err != nil {
		t.Fatal(err)
	}
	if _, err := validateWaitFor(waitForOpts{Condition: "ui_stable", Timeout: 121, Interval: .2}); err == nil || !strings.Contains(err.Error(), "上限 30 秒") {
		t.Fatal("越界的超时应说明上限", err)
	}
	if !strings.Contains(timeoutHint("content_changed"), "Observe") || timeoutHint("text_exists") != "" {
		t.Fatal("超时提示不对")
	}
	// 导航各阶段的失败带明确类别：发过按键的失败状态是结果不明，类别告诉前端该换做法还是只读核实。
	fail := navigateFail("input_mismatch", "读回：%q", "x")
	if fail.code != "input_mismatch" || fail.Content[0].Text != "读回：\"x\"" {
		t.Fatal(fail.code, fail.Content[0].Text)
	}
	if state, code := outcomeOf("App", map[string]any{"mode": "navigate"}, fail, true); state != stateUnknown || code != "input_mismatch" {
		t.Fatal(state, code)
	}
	if state, code := outcomeOf("App", map[string]any{"mode": "navigate"}, textResult("Navigated：title=x verified=true"), true); state != stateVerified || code != codeOK {
		t.Fatal(state, code)
	}
}
