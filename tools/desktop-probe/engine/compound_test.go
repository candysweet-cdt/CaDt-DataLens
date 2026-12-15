//go:build windows

package engine

// 复合工具的纯逻辑测试不启动应用或发送输入。
import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestObservationQuality(t *testing.T) {
	w := windowInfo{HWND: 1, PID: 2}
	pane := Node{Role: "pane", Rect: Rect{W: 100, H: 100}}
	var nodes []Node
	for i := 0; i < 16; i++ {
		nodes = append(nodes, pane)
	}
	if measurePage(w, nodes).state(pageQuality{}) != "partial" {
		t.Fatal("16 panes")
	}
	button := pane
	button.Name = "提交"
	button.Role = "button"
	button.Enabled = true
	nodes = append(nodes, button, button, button)
	q := measurePage(w, nodes)
	if q.state(pageQuality{}) != "stable" {
		t.Fatal(q)
	}
	prev := q
	prev.total = 90
	prev.controls = 20
	if q.state(prev) != "partial" {
		t.Fatal("missed regression")
	}
	prev.window.HWND++
	if q.state(prev) != "stable" {
		t.Fatal("history leaked")
	}
	nodes[0].Name = "加载中"
	if measurePage(w, nodes).state(pageQuality{}) != "loading" {
		t.Fatal("loading")
	}
	var sample waitSample
	if sample.match(q, false) {
		t.Fatal("first sample")
	}
	q.at = q.at.Add(110 * time.Millisecond)
	if !sample.match(q, false) {
		t.Fatal("stable")
	}
	q.fingerprint++
	if !sample.match(q, true) {
		t.Fatal("change")
	}
}

// Chromium/CEF/WebView 的界面树常被判 partial：指纹不变满 600ms 后 ui_stable 也要降级满足，
// 但 loading 与指纹变化都不能被当成无变化。
func TestWaitStableFallback(t *testing.T) {
	w := windowInfo{HWND: 1, PID: 2}
	pane := Node{Role: "pane", Rect: Rect{W: 100, H: 100}}
	var nodes []Node
	for i := 0; i < 16; i++ {
		nodes = append(nodes, pane)
	}
	q := measurePage(w, nodes)
	if q.state(pageQuality{}) != "partial" {
		t.Fatal("夹具应为 partial")
	}
	var sample waitSample
	if ok, fb := sample.matchState(q, false); ok || fb {
		t.Fatal("首帧不应满足")
	}
	q.at = q.at.Add(300 * time.Millisecond)
	if ok, _ := sample.matchState(q, false); ok {
		t.Fatal("600ms 内不应满足")
	}
	q.at = q.at.Add(350 * time.Millisecond)
	if ok, fb := sample.matchState(q, false); !ok || !fb {
		t.Fatal("partial 且指纹不变 650ms 应降级满足")
	}
	q.fingerprint++
	q.at = q.at.Add(10 * time.Millisecond)
	if ok, _ := sample.matchState(q, false); ok {
		t.Fatal("指纹变化后应重新计时")
	}
	load := Node{Role: "text", Name: "加载中", Enabled: true, Rect: Rect{W: 10, H: 10}}
	lq := measurePage(w, append(nodes, load))
	var loading waitSample
	if ok, _ := loading.matchState(lq, false); ok {
		t.Fatal("loading 不应满足")
	}
	lq.at = lq.at.Add(2 * time.Second)
	if ok, fb := loading.matchState(lq, false); ok || fb {
		t.Fatal("loading 不累计无变化时间")
	}
}
func TestSmartWaitParse(t *testing.T) {
	for _, tc := range []struct {
		args string
		ok   bool
	}{
		{`{"condition":"any_of","any_of":[{"condition":"text_exists","text":"日志"},{"condition":"ui_stable"}]}`, true},
		{`{"condition":"any_of","any_of":[{"condition":"any_of"}]}`, false},
		{`{"condition":"element_disappeared"}`, false}, {`{"condition":"text_exists","text":"ok","source":"invalid"}`, false},
		{`{"condition":"document_ready"}`, true}, {`{"condition":"element_appeared","text":"abc"}`, true},
	} {
		var m map[string]any
		if err := json.Unmarshal([]byte(tc.args), &m); err != nil {
			t.Fatal(err)
		}
		if _, err := parseSmartWait(m); (err == nil) != tc.ok {
			t.Fatal(tc, err)
		}
	}
}
func TestAfterAndSchema(t *testing.T) {
	for _, tc := range []struct {
		arg any
		ok  bool
	}{
		{"auto", true}, {"changes", true}, {"invalid", false}, {map[string]any{"wait": "text_exists", "observe": "verify"}, false},
		{map[string]any{"wait": "ui_stable", "observe": "controls", "timeout_ms": 3000.0}, true}, {map[string]any{"timeout_ms": 6000.0}, false},
	} {
		if _, err := parseAfter(tc.arg); (err == nil) != tc.ok {
			t.Fatal(tc, err)
		}
	}
	r := appendNote(textResult("accepted"), "timeout")
	if r.IsError || !strings.Contains(r.Content[1].Text, "do not repeat") {
		t.Fatal(r)
	}
	tools := workerTools()
	if len(tools) != 23 {
		t.Fatal(len(tools))
	}
	for _, tool := range tools {
		p := tool.InputSchema["properties"].(map[string]any)
		if supportsAfter(tool.Name) && p["after"] == nil {
			t.Fatal(tool.Name)
		}
	}
	if _, err := json.Marshal(tools); err != nil {
		t.Fatal(err)
	}
}
func TestWorkflowValidation(t *testing.T) {
	for _, tc := range []struct {
		actions string
		ok      bool
	}{
		{`[{"action":"bind","query":"保存","as":"$a"},{"action":"click","ref":"$a"},{"action":"wait","condition":"document_ready"},{"action":"scrape"}]`, true},
		{`[{"action":"click","ref":"$future"}]`, false},
		{`[{"action":"wait","condition":"active_window","text":"b"}]`, false},
		{`[{"action":"scrape","url":"x"}]`, false},
		{`[{"action":"wait","condition":"ui_stable","timeout":10}]`, false},
	} {
		var list []any
		if err := json.Unmarshal([]byte(tc.actions), &list); err != nil {
			t.Fatal(err)
		}
		if _, err := parseBatch(map[string]any{"window": "x", "actions": list}); (err == nil) != tc.ok {
			t.Fatal(tc, err)
		}
	}
}
func TestEnsureAppMatch(t *testing.T) {
	w := windowInfo{HWND: 1, Title: "App Title"}
	if _, err := appCandidate([]windowInfo{w, w}, "app"); err != errAmbiguous {
		t.Fatal(err)
	}
	if hit, err := appCandidate([]windowInfo{w}, "APP"); err != nil || hit != w {
		t.Fatal(err)
	}
}
