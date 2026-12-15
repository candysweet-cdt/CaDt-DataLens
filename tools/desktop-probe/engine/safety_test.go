//go:build windows

package engine

// safety_test.go：组合单元格、输入焦点与凭据的判定只用内存数据，不点击、不输入、不占桌面。

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestComboLeafMatches(t *testing.T) {
	cell := Node{Role: "dataitem", Name: "详细 删除", Depth: 3, Rect: Rect{1822, 557, 226, 60}, Enabled: true}
	detail := Node{Role: "button", Name: "详细", Depth: 4, Rect: Rect{1846, 573, 80, 30}, Enabled: true}
	remove := Node{Role: "button", Name: "删除", Depth: 4, Rect: Rect{1930, 573, 60, 30}, Enabled: true}
	// 行和行内按钮同时命中：只留按钮。
	if got := leafMatches([]Node{cell, detail}); len(got) != 1 || got[0].Name != "详细" {
		t.Fatal(got)
	}
	if got := leafMatches([]Node{cell, detail, remove}); len(got) != 2 {
		t.Fatal(got)
	}
	// 只有容器命中、后代里没有别的匹配：保持原样，交给组合检查处理。
	if got := leafMatches([]Node{cell}); len(got) != 1 || got[0].Name != cell.Name {
		t.Fatal(got)
	}
	// 矩形包含但深度不更大（兄弟节点重叠）不算容器。
	sibling := detail
	sibling.Depth = cell.Depth
	if got := leafMatches([]Node{cell, sibling}); len(got) != 2 {
		t.Fatal(got)
	}
}

func TestComboThreat(t *testing.T) {
	detail := Node{Role: "button", Name: "详细", Rect: Rect{1846, 573, 80, 30}, Enabled: true}
	remove := Node{Role: "button", Name: "删除", Rect: Rect{1930, 573, 60, 30}, Enabled: true}
	threat, hit := comboThreat([]Node{detail, remove}, screenPoint{1935, 587})
	if !threat || hit == nil || hit.Name != "删除" {
		t.Fatalf("中心落在删除上却没有识别出来：%v %v", threat, hit)
	}
	if threat, hit := comboThreat([]Node{remove, detail}, screenPoint{1886, 588}); !threat || hit == nil || hit.Name != "详细" {
		t.Fatal("候选顺序不应影响落点判断")
	}
	if threat, _ := comboThreat([]Node{detail}, screenPoint{1886, 588}); threat {
		t.Fatal("单个按钮不是组合")
	}
	inner := detail
	inner.Rect = Rect{1850, 575, 20, 20}
	if threat, _ := comboThreat([]Node{detail, inner}, screenPoint{1886, 588}); threat {
		t.Fatal("互相包含的两个控件不算并排")
	}
	if threat, hit := comboThreat(nil, screenPoint{1886, 588}); threat || hit != nil {
		t.Fatal("没有候选")
	}
}

func TestComboRoles(t *testing.T) {
	for _, role := range []string{"dataitem", "listitem", "treeitem", "custom", "type-50041"} {
		if !containerRole(role) {
			t.Fatal(role)
		}
	}
	for _, role := range []string{"button", "edit", "checkbox"} {
		if containerRole(role) || !actionRole(role) {
			t.Fatal(role)
		}
	}
	// 容差 2 像素：下边在 12（10+2）以内算包含，13 就不算。
	if containsRect(Rect{0, 0, 10, 10}, Rect{0, 12, 2, 1}) || !containsRect(Rect{0, 0, 10, 10}, Rect{0, 11, 2, 1}) {
		t.Fatal("包含判定的容差不对")
	}
}

func TestFocusJudgement(t *testing.T) {
	captcha := Node{Role: "edit", Name: "验证码", Rect: Rect{1100, 775, 160, 30}, Enabled: true}
	point := screenPoint{1140, 843}
	for _, tc := range []struct {
		name    string
		fact    focusFact
		point   screenPoint
		accept  bool
		certain bool
		has     string
	}{
		{"焦点是输入框", focusFact{focus: Node{Role: "edit"}}, point, true, true, ""},
		{"焦点带可写值", focusFact{focus: Node{Role: "custom"}, writable: true}, point, true, true, ""},
		{"焦点在按钮上且点偏了", focusFact{focus: Node{Role: "button", Name: "登录"}, near: []Node{captcha}}, point, false, false, "验证码"},
		// 焦点确实在按钮上时，即使落点在输入框里也不输入：键盘输入会进到焦点所在的控件。
		{"焦点在按钮上但落点在输入框内", focusFact{focus: Node{Role: "button", Name: "登录"}, near: []Node{captcha}}, screenPoint{1180, 790}, false, false, "登录"},
		{"焦点在页面上且落点在输入框内", focusFact{focus: Node{Role: "document"}, near: []Node{captcha}}, screenPoint{1180, 790}, true, true, ""},
		{"焦点在页面上、点偏到输入框下方", focusFact{focus: Node{Role: "document"}, near: []Node{captcha}}, point, false, false, "下"},
		{"附近没有输入框", focusFact{focus: Node{Role: "button", Name: "确定"}}, point, false, false, "附近也没有输入框"},
		{"附近输入框很远", focusFact{focus: Node{Role: "document"}, near: []Node{{Role: "edit", Name: "搜索", Rect: Rect{10, 10, 100, 20}}}}, point, true, false, "未能确认"},
	} {
		got := judgeFocus(tc.fact, tc.point)
		if got.accept != tc.accept || got.certain != tc.certain {
			t.Errorf("%s: %+v", tc.name, got)
		}
		if tc.has != "" && !strings.Contains(got.reason, tc.has) {
			t.Errorf("%s: 提示里缺 %q：%q", tc.name, tc.has, got.reason)
		}
	}
	if describe(Node{Role: "edit", ItemStatus: "protected", Name: "不应出现"}) != "edit protected" {
		t.Fatal("受保护输入框不应带出名称")
	}
	if sideOf(0, 60) != "下" || sideOf(-50, 0) != "左" || sideOf(30, 40) != "下右" {
		t.Fatal("方向说明不对")
	}
	dx, dy := offsetFrom(captcha.Rect, point)
	if dx != 0 || dy != 39 {
		t.Fatal(dx, dy)
	}
}

func TestSecretStore(t *testing.T) {
	var store secretStore
	good := `{"owner":"go:1","action":"replace","items":[{"ref":"cred_1","label":"登录密码","value":"p@ss"}]}`
	if store.apply(json.RawMessage(good)) != nil {
		t.Fatal("合法指令被拒")
	}
	if item, ok := store.lookup("cred_1"); !ok || item.value != "p@ss" || item.label != "登录密码" {
		t.Fatal(item, ok)
	}
	if strings.Contains(store.catalog(), "p@ss") || !strings.Contains(store.catalog(), "cred_1(登录密码)") {
		t.Fatal("目录里不能出现值", store.catalog())
	}
	for _, bad := range []string{
		`{"owner":"go:1","action":"replace","items":[{"ref":"x","value":"v"}]}`,
		`{"owner":"go:1","action":"replace","items":[{"ref":"cred_1","value":""}]}`,
		`{"owner":"go:1","action":"bogus","items":[]}`,
		`not json`,
		`{"action":"replace","items":[{"ref":"cred_1","value":"` + strings.Repeat("长", 1025) + `"}]}`,
	} {
		if store.apply(json.RawMessage(bad)) == nil {
			t.Errorf("不合规指令没有被拒：%s", bad[:40])
		}
		if item, ok := store.lookup("cred_1"); !ok || item.value != "p@ss" {
			t.Fatal("被拒的指令不应该改动已有凭据")
		}
	}
	// 空清单等价于撤回。
	if store.apply(json.RawMessage(`{"action":"replace","items":[]}`)) != nil || store.count() != 0 {
		t.Fatal("空清单应清空")
	}
	store.apply(json.RawMessage(good))
	for _, item := range store.items {
		item.expires = time.Now().Add(-time.Second)
		store.items["cred_1"] = item
	}
	if _, ok := store.lookup("cred_1"); ok || store.count() != 0 {
		t.Fatal("过期的凭据不应再可用")
	}
}

func TestFocusRejected(t *testing.T) {
	res := focusRejected("点击后焦点在按钮上")
	if res.code != "focus_mismatch" || !res.IsError {
		t.Fatal(res.code, res.IsError)
	}
	// 没发出去：改了再试；已经发出去（输入已发送、焦点变化）：只能核实。
	if state, code := outcomeOf("Type", nil, res, false); state != stateNotSent || code != "focus_mismatch" {
		t.Fatal(state, code)
	}
	if state, code := outcomeOf("Type", nil, res, true); state != stateUnknown || code != "focus_mismatch" {
		t.Fatal(state, code)
	}
}

func TestSecretAllowed(t *testing.T) {
	for _, tc := range []struct {
		mode            string
		password, known bool
		offered         int
		ok              bool
	}{
		{writeSecret, true, true, 1, true},
		{writeSecret, false, true, 1, false},
		{writeSecret, true, false, 1, false},
		{writeText, true, true, 0, true},
		{writeText, true, true, 1, false},
		{writeText, false, true, 1, true},
	} {
		if err := secretAllowed(tc.mode, tc.password, tc.known, tc.offered); (err == nil) != tc.ok {
			t.Errorf("%+v: %v", tc, err)
		}
	}
	if err := secretAllowed(writeSecret, false, true, 0); err == nil || classifyError(err.Error()) != "secret_mismatch" {
		t.Fatal("凭据写错位置应归为 secret_mismatch")
	}
}

// 宿主按权限档下发策略：auto / full 档不强制凭据通道，edit 档保持原规则。
func TestSecretPolicy(t *testing.T) {
	defer relaxedSecretMode.Store(false)
	var store secretStore
	for _, tc := range []struct {
		raw         string
		relaxed     bool
		plaintextOK bool
	}{
		{`{"secretOnly":false}`, true, true},
		{`{"secretOnly":true}`, false, false},
	} {
		if err := store.applyPolicy(json.RawMessage(tc.raw)); err != nil {
			t.Fatalf("%s: %v", tc.raw, err)
		}
		if relaxedSecretMode.Load() != tc.relaxed {
			t.Errorf("%s: relaxed=%v，应为 %v", tc.raw, relaxedSecretMode.Load(), tc.relaxed)
		}
		err := secretAllowed(writeText, true, true, 1)
		if (err == nil) != tc.plaintextOK {
			t.Errorf("%s: 明文判定 err=%v", tc.raw, err)
		}
	}
	if err := store.applyPolicy(json.RawMessage(`{}`)); err == nil {
		t.Fatal("缺 secretOnly 的策略应被拒绝")
	}
}
