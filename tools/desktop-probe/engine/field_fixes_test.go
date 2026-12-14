//go:build windows

package engine

// field_fixes_test.go：2026-12-14 实机日志（session-mxm4wyvoezohh）暴露的问题里，能用内存数据复现的部分。
// 亲缘复查的 COM 流程、真实浏览器里的读回落定都需要桌面，这里只钉住判定函数与回执口径。

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// 落点元素是目标的祖先时才在它里面找目标；整页容器包着目标说明不了什么。
func TestKinSearchAllowed(t *testing.T) {
	button := Rect{1800, 5, 60, 30}
	for _, tc := range []struct {
		name    string
		hit     Rect
		want    Rect
		allowed bool
	}{
		{"单元包着按钮", Rect{1780, 0, 120, 40}, button, true},
		{"整行包着按钮", Rect{0, 0, 2000, 40}, button, true},
		{"同样大小", button, button, true},
		{"整页容器", Rect{0, 0, 2560, 1368}, button, false},
		{"不包含目标", Rect{0, 0, 100, 40}, button, false},
		{"落点矩形为空", Rect{}, button, false},
		{"目标矩形为空", Rect{0, 0, 100, 40}, Rect{}, false},
	} {
		if got := kinSearchAllowed(tc.hit, tc.want); got != tc.allowed {
			t.Errorf("%s: allowed=%t", tc.name, got)
		}
	}
}

// 实机：网址输入后立刻读回只剩前半截，被误判成「与网址不一致」。地址用文档保留网段。
func TestAwaitValueSettles(t *testing.T) {
	clock := time.Unix(0, 0)
	now := func() time.Time { return clock }
	pause := func(d time.Duration) { clock = clock.Add(d) }
	url := "http://192.0.2.10:82/"
	values := []string{"http://192.0.2", "http://192.0.2.10:", url}
	reads := 0
	got, ok := awaitValue(func() (string, bool) {
		v := values[min(reads, len(values)-1)]
		reads++
		return v, true
	}, url, 1500*time.Millisecond, now, pause)
	if !ok || got != url || reads != 3 {
		t.Fatal("输入到一半就下了结论：", got, ok, reads)
	}
	// 稳定地对不上（自动格式化）：不空等到时限。
	reads, clock = 0, time.Unix(0, 0)
	got, ok = awaitValue(func() (string, bool) { reads++; return "别的值", true }, "期望", 5*time.Second, now, pause)
	if !ok || got != "别的值" || clock.After(time.Unix(0, 0).Add(valueSettle+time.Second)) {
		t.Fatal(got, ok, clock)
	}
	// 一直在变：到时限按当时的值返回，不无限等。
	reads, clock = 0, time.Unix(0, 0)
	got, ok = awaitValue(func() (string, bool) { reads++; return fmt.Sprint(reads), true }, "期望", 300*time.Millisecond, now, pause)
	if !ok || got != fmt.Sprint(reads) || clock != time.Unix(0, 0).Add(320*time.Millisecond) {
		t.Fatal(got, ok, reads, clock)
	}
	// 读不到值（密码框、没有 Value 的控件）：不重试。
	reads = 0
	if got, ok = awaitValue(func() (string, bool) { reads++; return "", false }, "x", time.Second, now, pause); ok || got != "" || reads != 1 {
		t.Fatal(got, ok, reads)
	}
}

// 动作后的等待条件已满足、或模型要求的值核对成立：回执记 verified，而不是一律 accepted。
func TestOutcomeVerifiedWhenPostconditionConfirmed(t *testing.T) {
	typed := func(verified bool) callResult {
		return callResult{Content: []contentItem{{Type: "text", Text: "Typed"}}, verified: verified}
	}
	if state, code := outcomeOf("Type", nil, typed(true), true); state != stateVerified || code != codeOK {
		t.Fatal(state, code)
	}
	if state, _ := outcomeOf("Type", nil, typed(false), true); state != stateAccepted {
		t.Fatal("没有后置条件不该记 verified：", state)
	}
	click := map[string]any{"action": "click"}
	if state, _ := outcomeOf("Find", click, typed(true), true); state != stateVerified {
		t.Fatal(state)
	}
	// 核对标记不能把失败结果变成 verified。
	if state, code := outcomeOf("Type", nil, callResult{Content: []contentItem{{Type: "text", Text: "x"}}, IsError: true, verified: true, code: "wait_timeout"}, true); state != stateUnknown || code != "wait_timeout" {
		t.Fatal(state, code)
	}
	if got := withReceipt("Type", nil, typed(true), true).Content[0].Text; !strings.HasSuffix(got, "\n[state=verified code=ok sent=true]") {
		t.Fatal(got)
	}
}

// 实机里归错类的几条错误：after 的 timeout_ms 范围（原记 unknown、没有示例）、最小化窗口、亲缘复查失败。
func TestFieldErrorClasses(t *testing.T) {
	for text, want := range map[string]string{
		"匹配 \"时空纪元\" 的只有已最小化的窗口「时空科技局 · 时空纪元图志 - 夸克」，无法观察或操作；请改用可见窗口的标题（当前可见：\"Google Chrome\"）": "window_missing",
		"目标控件已变化或不可用：落点 (120,1006) 上是 group，不是目标 menuitem \"APP管理\"，请重新观察":                       "stale_ref",
	} {
		if got := classifyError(text); got != want {
			t.Errorf("%q -> %s，应为 %s", text, got, want)
		}
	}
	// after 参数写错：文案里没有归类字眼，必须显式带类别，末尾才附得上示例。
	// 这里只能放写错的值：合法的 after 会越过参数校验走到真实工具（见 main_test.go 的封存）。
	server := &probeServer{}
	for _, after := range []any{map[string]any{"timeout_ms": 8000.0}, map[string]any{"wait": "nope"}, map[string]any{"observe": "nope"}, "invalid"} {
		args := map[string]any{"after": after, "shortcut": "enter"}
		if got := server.withAfter("Shortcut", args); !got.IsError || got.code != "invalid_param" {
			t.Fatalf("%v：code=%q", after, got.code)
		}
	}
	got := withReceipt("Shortcut", nil, server.withAfter("Shortcut", map[string]any{"after": map[string]any{"timeout_ms": 8000.0}}), false).Content[0].Text
	if !strings.HasSuffix(got, "\n示例：\"after\":{\"wait\":\"ui_stable\",\"timeout_ms\":500}\n[state=not_sent code=invalid_param sent=false]") {
		t.Fatal(got)
	}
	// 等待条件已满足后的观察失败只是旁注：不能带「不要重发」，否则前端 Coach 会提示「动作可能已生效」。
	side := sideNote(textResult("Clicked"), "界面观察未完成")
	if side.IsError || side.Content[1].Text != "after observe skipped: 界面观察未完成" {
		t.Fatal(side)
	}
}

// 被拒的密码明文只留摘要；随后同一段明文要进别的控件时据此拦下。
func TestRefusedSecretMemory(t *testing.T) {
	if secretRefusedRecently("never-typed") || secretRefusedRecently("") {
		t.Fatal("没有被拒过却不该记得")
	}
	rememberRefusedSecret("s3cret-one")
	if !secretRefusedRecently("s3cret-one") || secretRefusedRecently("s3cret-two") || secretRefusedRecently("") {
		t.Fatal("只认刚才被拒的那一段")
	}
	rememberRefusedSecret("")
	if !secretRefusedRecently("s3cret-one") {
		t.Fatal("空内容不应该抹掉已有记录")
	}
}

// 示例要跟着错误走：凭据类错误不能带 loc 的通用示例（等于教模型绕过受保护字段）。
func TestExampleForFieldErrors(t *testing.T) {
	if got := exampleFor("Type", "密码这类敏感内容不要用 text 明文传：请用户在「桌面控制」页面点「安全提供凭据」"); got != `{"secret":"cred_1"} 或 {"secret":"cred_1","protected":2}` {
		t.Fatal(got)
	}
	for text, want := range map[string]string{
		"timeout_ms 需为 100..5000":           `"after":{"wait":"ui_stable","timeout_ms":500}`,
		"原生按钮清单仅接受 window 和 native_buttons": `{"window":"标题","native_buttons":true}`,
	} {
		if got := exampleFor("Shortcut", text); got != want {
			t.Errorf("%q -> %s", text, got)
		}
	}
	for name, mark := range map[string]string{"Act": `"action":"invoke"`, "Batch": `"actions":[`, "Verify": `"condition":` + `"enabled"`} {
		if got := exampleFor(name, "未知"); !strings.Contains(got, mark) {
			t.Errorf("%s 的示例应含 %s：%s", name, mark, got)
		}
	}
	if got := exampleFor("Act", "未知语义动作"); !strings.Contains(got, "Find(action=click)") {
		t.Fatal(got)
	}
}

// 输入回执带出实际落进的控件；密码框不带名称。
func TestFocusLabel(t *testing.T) {
	for _, tc := range []struct {
		fact focusFact
		want string
	}{
		{focusFact{password: true}, "edit protected（密码框）"},
		{focusFact{focus: Node{Role: "edit", Name: "账号"}}, `edit "账号"`},
		{focusFact{focus: Node{Role: "edit", Name: "x", ItemStatus: "protected"}}, "edit protected"},
	} {
		if got := focusLabel(tc.fact); got != tc.want {
			t.Errorf("%q，应为 %q", got, tc.want)
		}
	}
}
