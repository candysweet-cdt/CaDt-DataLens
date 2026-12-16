//go:build windows

package engine

// receipt_test.go：回执与失败归类只用内存数据，不进入发送阶段，也不占用桌面。
// 错误文本都取自各工具的真实文案：改文案而没同步分类表时这里会红。

import (
	"strings"
	"testing"
)

func TestReceiptCarriesAction(t *testing.T) {
	move := newMouseInput(mouseInput{flags: mouseMove})
	if carriesAction([]input{move}) {
		t.Fatal("纯指针移动不算动作")
	}
	for _, in := range []input{
		newMouseInput(mouseInput{flags: mouseLeftDown}),
		newMouseInput(mouseInput{mouseData: 120, flags: mouseHWheel}),
		newMouseInput(mouseInput{mouseData: 120, flags: mouseWheel}),
		newKeyInput(keybdInput{scan: 'a', flags: keyUnicode | keyUp}),
	} {
		if !carriesAction([]input{move, in}) {
			t.Fatal("没有认出已发送的动作", in)
		}
	}
	// 单独的抬起事件不算动作：释放按键是收尾，不是新的操作。
	if carriesAction([]input{newMouseInput(mouseInput{flags: mouseLeftUp})}) {
		t.Fatal("抬起不应计入动作")
	}
}

func TestReceiptClassify(t *testing.T) {
	for _, tc := range []struct{ text, code string }{
		{"连续失败，暂缓操作，请重新观察", "cooldown"},
		{"检测到新键鼠输入，已停止后续动作", "input_changed"},
		{"已请求停止", "stopped"},
		{"无法确认前台输入状态", "lease"},
		{"等待上限 30 秒", "limit"},
		{"clicks 超出范围 0..3", "limit"},
		{"等待条件超出原窗口或 5 秒限制", "limit"},
		{"executed=true verified=false；动作已发出，请检查状态，勿重放。等待 text_exists 超时", "result_unknown"},
		{"已发出启动请求，未确认唯一窗口，请检查，勿重复启动", "result_unknown"},
		{"label 5140 无效，请先调用 Snapshot(use_vision=true, use_annotation=true) 获取带编号截图", "stale_ref"},
		{"引用无效、过期或窗口已变化，请重新 Observe", "stale_ref"},
		{"目标控件已变化或不可用，请重新观察", "stale_ref"},
		{"目标身份已变化，请重新 Observe", "stale_ref"},
		{"步骤 2 引用无效或类型不匹配，未执行", "stale_ref"},
		{"未能唯一确认引用", "stale_ref"},
		{"Ambiguous match: 2 interactive elements match \"详细\"", "ambiguous"},
		{"多个窗口匹配 \"Chrome\"，请收窄 window", "ambiguous"},
		{"没有标题匹配 \"Chrome\" 的可见窗口", "window_missing"},
		{"No interactive element matches \"x\". Try a shorter query, regex=true, or call Snapshot to see the names.", "no_match"},
		{"未发现目标，界面停滞或已达上限，已滚动 5 次", "no_match"},
		{"无法唯一定位输入框", "no_match"},
		{"等待 document_ready 超时（5.0s，轮询 3 次）：前台网页正文", "wait_timeout"},
		{"原目标窗口已变化或验证超时", "wait_timeout"},
		{"查找不完整 (nodes)，取消动作", "truncated"},
		{"UIA 初始化失败：CoCreateInstance 失败", "uia_error"},
		{"控件类型不支持此语义动作", "unsupported"},
		{"目标窗口、位置或前台已变化，请重新观察", "target_changed"},
		{"点击后输入焦点已变化，停止输入", "target_changed"},
		{"目标位置已被遮挡，请重新观察", "target_changed"},
		{"观察期间窗口变化", "target_changed"},
		{"观察目标变化", "target_changed"},
		{"Find 写操作要求目标已在前台", "focus_mismatch"},
		{"坐标不在授权的前台窗口内，请重新观察", "focus_mismatch"},
		{"action 必须是 list / click / type / invoke / set_value", "invalid_param"},
		{"未知反馈模式", "invalid_param"},
		{"after 需要反馈模式或对象", "invalid_param"},
		{"请提供完整的开始菜单名称", "invalid_param"},
		{"内置 Worker 仅启动已登记的应用", "invalid_param"},
	} {
		if got := classifyError(tc.text); got != tc.code {
			t.Errorf("%q -> %s，应为 %s", tc.text, got, tc.code)
		}
	}
}

func TestReceiptOutcome(t *testing.T) {
	click := map[string]any{"action": "click"}
	for _, tc := range []struct {
		name      string
		args      map[string]any
		res       callResult
		sent      bool
		tail      string
		untouched bool
	}{
		{"只读成功不加回执", nil, textResult("rows=3"), false, "", true},
		{"带图的结果原样返回", nil, callResult{Content: []contentItem{{Type: "text"}, {Type: "image"}}}, false, "", true},
		{"悬停没有发出动作", nil, textResult("Hovered at (1,2)"), false, "[state=accepted code=ok sent=false]", false},
		{"已发送", nil, textResult("Clicked"), true, "[state=accepted code=ok sent=true]", false},
		{"回读成立", nil, callResult{Content: []contentItem{{Type: "text", Text: "Typed"}}, verified: true}, true, "[state=verified code=ok sent=true]", false},
		{"发送前失败", click, errResult("No interactive element matches \"x\""), false, "[state=not_sent code=no_match sent=false]", false},
		{"发送后失败只能核实", click, errResult("点击后输入焦点已变化，停止输入"), true, "[state=result_unknown code=target_changed sent=true]", false},
		{"冷却拦截", nil, errResult(cooldownRestMessage), false, "[state=blocked code=cooldown sent=false]", false},
		{"用户接管", nil, errResult("检测到新键鼠输入，已停止后续动作"), false, "[state=blocked code=input_changed sent=false]", false},
	} {
		got := withReceipt("Click", tc.args, tc.res, tc.sent)
		text := got.Content[0].Text
		if tc.untouched {
			if text != tc.res.Content[0].Text {
				t.Errorf("%s: 不该改写文本：%q", tc.name, text)
			}
			continue
		}
		if !strings.HasSuffix(text, tc.tail) {
			t.Errorf("%s: %q 应以 %s 结尾", tc.name, text, tc.tail)
		}
	}
	// Find 的 list 是只读，click 才是写操作。
	if got := withReceipt("Find", nil, textResult("2 match(es)"), true); got.Content[0].Text != "2 match(es)" {
		t.Fatal("只读的 Find 不该带回执")
	}
	// 参数类错误带示例：示例在回执之前，回执永远是最后一行。
	invalid := errResult("after 需要反馈模式或对象")
	got := withReceipt("Click", nil, invalid, false).Content[0].Text
	if !strings.Contains(got, "\n示例："+afterExample) || !strings.HasSuffix(got, "\n[state=not_sent code=invalid_param sent=false]") {
		t.Fatal(got)
	}
}

func TestReceiptBatchOutcome(t *testing.T) {
	for _, tc := range []struct {
		steps string
		state string
		code  string
	}{
		{`[{"state":"not_sent","code":"not_ready"}]`, stateNotSent, "not_ready"},
		{`[{"state":"accepted"},{"state":"not_sent","code":"precondition_failed"}]`, statePartial, "precondition_failed"},
		{`[{"state":"verified"},{"state":"skipped"},{"state":"not_sent"}]`, statePartial, "precondition_failed"},
		{`[{"state":"accepted"},{"state":"sent_unverified","code":"result_unknown"}]`, stateUnknown, codeUnknownOutcome},
	} {
		state, code, ok := batchOutcome(tc.steps)
		if !ok || state != tc.state || code != tc.code {
			t.Errorf("%s -> %s %s", tc.steps, state, code)
		}
		res := withReceipt("Batch", nil, errResult(tc.steps), true)
		if res.Content[0].Text != tc.steps {
			t.Fatal("Batch 的 JSON 不能追加文本行")
		}
	}
	// 批次没跑起来的纯文本错误（参数、引用预检）：没有 JSON 可破坏，照常带回执。
	plain := withReceipt("Batch", nil, errResult("步骤 1: 未知字段 x"), false).Content[0].Text
	if !strings.HasSuffix(plain, "\n[state=not_sent code=invalid_param sent=false]") {
		t.Fatal(plain)
	}
	if _, _, ok := batchOutcome("步骤 1 不是对象"); ok {
		t.Fatal("普通文本不是批次回执")
	}
}
