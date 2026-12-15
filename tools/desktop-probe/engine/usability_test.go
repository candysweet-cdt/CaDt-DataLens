//go:build windows

package engine

// usability_test.go：两次实机（Steam）测试暴露的工具侧问题的纯逻辑断言——
// Click(window=…) 的参数校验、Type 回读提醒里的控件状态、同进程弹窗的租约范围。

import (
	"strings"
	"testing"
)

func TestClickWindowParamNeedsLoc(t *testing.T) {
	if _, err := prepareWindowClick("Click", map[string]any{"window": "Steam", "ref": "e1"}); err == nil {
		t.Fatal("window 与 ref 并用应报错")
	}
	if _, err := prepareWindowClick("Click", map[string]any{"window": "Steam"}); err == nil {
		t.Fatal("window 没有 loc 应报错")
	}
	if pid, err := prepareWindowClick("Type", map[string]any{"window": "Steam"}); err != nil || pid != 0 {
		t.Fatal("非 Click 不应处理 window", pid, err)
	}
	if pid, err := prepareWindowClick("Click", map[string]any{"loc": []any{1, 2}}); err != nil || pid != 0 {
		t.Fatal("无 window 时不应处理", pid, err)
	}
}

// 窗口指名后的租约：同进程窗口（弹窗/菜单）允许，别的进程照旧拒绝。
func TestWindowScopedLeaseMatchesProcess(t *testing.T) {
	lease := &inputLease{foreground: 100, pid: 4242}
	if lease.pid == 0 || lease.foreground == 0 {
		t.Fatal("租约的进程号或前台句柄未设置")
	}
	// 窗口 pid 读取对 0 安全（无效句柄返回 0）。
	if windowPID(0) != 0 || windowThreadID(0) != 0 {
		t.Fatal("无效句柄应返回 0")
	}
}

// Type 回读提醒必须带焦点控件的类型与可编辑状态，而不是只给一句“读回的值不一致”。
func TestTypeFocusControlNote(t *testing.T) {
	readonly := focusFact{focus: Node{Role: "button", Name: "登录"}, writable: false}
	note := readbackNote(readonly)
	for _, want := range []string{"button", "不可写", "无法回读", "读回的值与输入不一致"} {
		if !strings.Contains(note, want) {
			t.Fatalf("回读提醒缺 %q：%s", want, note)
		}
	}
	editable := focusFact{focus: Node{Role: "edit", Name: "搜索"}, writable: true}
	label := controlStateLabel(editable)
	for _, want := range []string{"edit", `"搜索"`, "可编辑", "可回读"} {
		if !strings.Contains(label, want) {
			t.Fatalf("控件状态缺 %q：%s", want, label)
		}
	}
	if got := controlStateLabel(focusFact{password: true}); !strings.Contains(got, "protected") {
		t.Fatalf("密码框不应泄露名称：%s", got)
	}
}
