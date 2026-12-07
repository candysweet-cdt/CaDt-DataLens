//go:build windows

package browser

import (
	"strings"
	"testing"
)

// TestBrowserPickPayload 守住页面 → 宿主拾取消息的准入规则。
// 站点自己的 postMessage（含库原样回显的那条）会走同一个 MessageCallback，
// 这里错一点就会把任意页面消息当成拾取结果。
func TestBrowserPickPayload(t *testing.T) {
	cases := []struct {
		name    string
		message string
		ok      bool
	}{
		{"合法载荷", `cadt-pick:{"picks":[{"selector":"#a"}],"page":{"url":"http://localhost:5173/"}}`, true},
		{"缺少前缀", `{"picks":[{"selector":"#a"}]}`, false},
		{"前缀相近但不符", `cadt-pickx:{"picks":[{"selector":"#a"}]}`, false},
		{"空载荷", `cadt-pick:`, false},
		{"非法 JSON", `cadt-pick:{oops}`, false},
		{"picks 不是数组", `cadt-pick:{"picks":"x"}`, false},
		{"picks 为空", `cadt-pick:{"picks":[]}`, false},
		{"缺少 picks", `cadt-pick:{"page":{}}`, false},
		{"数组顶层", `cadt-pick:[{"selector":"#a"}]`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payload, ok := browserPickPayload(tc.message)
			if ok != tc.ok {
				t.Fatalf("ok=%v，期望 %v（message=%q）", ok, tc.ok, tc.message)
			}
			if ok && payload == nil {
				t.Fatalf("ok=true 但 payload 为 nil")
			}
		})
	}
}

// TestBrowserPickPayloadTooLarge 超大消息直接丢弃：页面的 postMessage 不受我们控制，
// 不能让一次乱发把 JSON 解到宿主线程上。
func TestBrowserPickPayloadTooLarge(t *testing.T) {
	big := `cadt-pick:{"picks":[{"selector":"` + strings.Repeat("x", browserPickMaxMessageBytes) + `"}]}`
	if _, ok := browserPickPayload(big); ok {
		t.Fatalf("超过 %d 字节的消息不应被接受", browserPickMaxMessageBytes)
	}
}

// TestBrowserPageMessageIgnoresWhenNotPicking 不在拾取态时任何消息都不上报。
func TestBrowserPageMessageIgnoresWhenNotPicking(t *testing.T) {
	emitted := 0
	inst := &browserInstance{id: "t1", emit: func(string, interface{}) { emitted++ }}
	browserPageMessage(inst, `cadt-pick:{"picks":[{"selector":"#a"}]}`)
	if emitted != 0 {
		t.Fatalf("未在拾取态却上报了 %d 次", emitted)
	}
	inst.picking = true
	browserPageMessage(inst, `cadt-pick:{"picks":[{"selector":"#a"}]}`)
	if emitted != 1 {
		t.Fatalf("拾取态下应上报 1 次，实际 %d 次", emitted)
	}
	// 站点自己的普通消息即便在拾取态也不上报
	browserPageMessage(inst, `hello`)
	if emitted != 1 {
		t.Fatalf("普通消息不应上报，实际 %d 次", emitted)
	}
}
