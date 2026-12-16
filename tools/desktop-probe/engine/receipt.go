//go:build windows

package engine

// receipt.go：每次工具调用的统一执行回执与失败冷却。
// 回执回答三个问题：动作发出去没有（sent）、现在是什么状态（state）、失败属于哪一类（code）。
// 只有真正进入发送阶段才可能把界面改坏，所以冷却也只统计这一类失败；
// 参数写错、没找到目标、引用过期、等待超时都发生在发送之前，不计入。
// Batch / Act 的结果是逐步 JSON（自带 state），不追加文本行。

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"unsafe"
)

// actionSeq 是进入发送阶段的计数。按键、鼠标按下、滚轮、语义动作、启动应用、写剪贴板才递增；
// 纯指针移动、观察与定位不计。
var actionSeq atomic.Uint64

func markSent() { actionSeq.Add(1) }

// carriesAction：这一项 SendInput 是否会改变界面或输入状态。
func carriesAction(inputs []input) bool {
	for _, in := range inputs {
		if in.typ == inputKeyboard {
			return true
		}
		flags := (*mouseInput)(unsafe.Pointer(&in.data[0])).flags
		if flags&(mouseLeftDown|mouseRightDown|mouseMiddleDown|mouseWheel|mouseHWheel) != 0 {
			return true
		}
	}
	return false
}

// 执行状态。
const (
	stateAccepted       = "accepted"       // 已发送，未验证
	stateVerified       = "verified"       // 已发送且回读成立
	stateNotSent        = "not_sent"       // 没有发出任何动作
	stateUnknown        = "result_unknown" // 已发送，结果不确定：只能只读核实，禁止重放
	statePartial        = "partial"        // 批次里前面的步骤已执行，后面停止
	stateBlocked        = "blocked"        // 被保护机制拦下
	codeOK              = "ok"
	codeUnknownOutcome  = "result_unknown"
	cooldownRestMessage = "连续失败，暂缓操作"
)

// 错误类别。顺序即优先级：先认保护机制与发送结果，再认定位，最后才是参数。
// 标记都取自各工具真实的错误文本；改错误文案时同步这里（receipt_test.go 逐条钉住）。
var errorClasses = []struct {
	code  string
	marks []string
}{
	{"cooldown", []string{cooldownRestMessage}},
	{"input_changed", []string{"检测到新键鼠输入", "用户输入变化"}},
	{"stopped", []string{"已请求停止"}},
	{"lease", []string{"无法确认前台输入状态"}},
	{"limit", []string{"超出", "最多 32 项", "输入过长", "等待上限", "不直接写入文件", "带审批的命令工具", "工具参数过大"}},
	{"result_unknown", []string{"executed=true verified=false", "发送结果不确定", "发送异常", "已发出启动请求"}},
	{"send_failed", []string{"sendinput"}},
	{"secret_mismatch", []string{"只能写入受保护的密码框", "密码框不接受明文", "凭据 "}},
	{"stale_ref", []string{"引用无效", "无效，请先调用 snapshot", "已过期", "游标无效", "引用尚未绑定", "唯一确认引用", "label ", "控件已变化或不可用", "目标身份已变化", "目标引用已过期"}},
	{"ambiguous", []string{"ambiguous match", "多个可操作目标", "不唯一", "多个窗口匹配", "存在多个"}},
	{"window_missing", []string{"没有标题匹配", "没有标题包含", "没有目标窗口", "没有前台窗口", "窗口已关闭", "已最小化的窗口", "窗口引用已失效"}},
	{"no_match", []string{"no interactive element matches", "未找到", "没有匹配", "未发现目标", "没有找到", "无法唯一定位", "未读取到正文", "未发现"}},
	{"wait_timeout", []string{"超时"}},
	{"truncated", []string{"truncated", "不完整", "未完成"}},
	{"uia_error", []string{"uia 初始化失败", "worker 忙", "单次请求超", "com"}},
	{"combo_container", []string{"组合单元格"}},
	{"unsupported", []string{"不支持", "未实现", "仅支持"}},
	{"target_changed", []string{"已变化", "目标变化", "遮挡", "窗口变化", "无法把窗口"}},
	{"focus_mismatch", []string{"前台"}},
	{"invalid_param", []string{"必须", "无效", "未知", "不能", "应为", "需要", "仅", "越界", "参数", "请提供", "不接受"}},
}

func classifyError(text string) string {
	lower := strings.ToLower(text)
	for _, class := range errorClasses {
		for _, mark := range class.marks {
			if strings.Contains(lower, mark) {
				return class.code
			}
		}
	}
	return "unknown"
}

// batchOutcome 读取 Batch / Act 失败结果里每一步的状态。
func batchOutcome(text string) (state, code string, ok bool) {
	var steps []struct {
		State string `json:"state"`
		Code  string `json:"code"`
	}
	if json.Unmarshal([]byte(text), &steps) != nil || len(steps) == 0 {
		return "", "", false
	}
	executed := false
	for _, step := range steps {
		switch step.State {
		case "unconfirmed", "sent_unverified":
			return stateUnknown, codeUnknownOutcome, true
		case "accepted", "verified":
			executed = true
		}
	}
	last := steps[len(steps)-1]
	if executed {
		code = last.Code
		if code == "" {
			code = "precondition_failed"
		}
		return statePartial, code, true
	}
	code = last.Code
	if code == "" {
		code = "precondition_failed"
	}
	return stateNotSent, code, true
}

// outcomeOf 给一次调用定性。state 为空表示不需要文本回执（只读且成功）。
func outcomeOf(name string, args map[string]any, res callResult, sent bool) (state, code string) {
	text := ""
	if len(res.Content) > 0 {
		text = res.Content[0].Text
	}
	if res.IsError {
		if name == "Batch" || name == "Act" {
			if state, code, ok := batchOutcome(text); ok {
				return state, code
			}
		}
		code := res.code
		if code == "" {
			code = classifyError(text)
		}
		if sent {
			return stateUnknown, code
		}
		switch code {
		case "cooldown", "input_changed", "stopped", "app_blocked":
			return stateBlocked, code
		}
		return stateNotSent, code
	}
	if !workerMutation(name, args) || name == "Batch" || name == "Act" {
		return "", ""
	}
	// 后置条件已确认（after.wait 已满足、verify_value 回读成立）才算 verified，否则只是 accepted。
	if res.verified {
		return stateVerified, codeOK
	}
	return stateAccepted, codeOK
}

// paramError：参数写错的统一出口。回执归类不必依赖错误文案里的字眼，末尾会附上正确示例。
func paramError(text string) callResult {
	res := errResult(text)
	res.code = "invalid_param"
	return res
}

// sideNote：动作后的等待条件已经满足，只是附带的观察没取到（页面正在跳转、界面读不完整）。
// 与 appendNote 区分开：那种情况动作结果未确认，要提醒模型不要重发。
func sideNote(r callResult, note string) callResult {
	r.Content = append(r.Content, contentItem{Type: "text", Text: "after observe skipped: " + note})
	return r
}

func receiptLine(state, code string, sent bool) string {
	return fmt.Sprintf("[state=%s code=%s sent=%t]", state, code, sent)
}

func withReceipt(name string, args map[string]any, res callResult, sent bool) callResult {
	if name == "Batch" || name == "Act" {
		// 逐步结果是 JSON，自带 state；追加文本会让调用方无法解析。
		// 没跑起来的纯文本错误（参数、引用预检）不是 JSON，照常带回执。
		if len(res.Content) == 0 || jsonLead(res.Content[0].Text) {
			return res
		}
	}
	state, code := outcomeOf(name, args, res, sent)
	if state == "" || len(res.Content) == 0 || res.Content[0].Type != "text" {
		return res
	}
	body := strings.TrimRight(res.Content[0].Text, "\n")
	// 参数类错误附上正确示例，放在回执之前：回执永远是最后一行（前端只认最后一行）。
	if code == "invalid_param" {
		if example := exampleFor(name, body); example != "" {
			body += "\n示例：" + example
		}
	}
	if len(res.Content) == 1 {
		res.Content[0].Text = body + "\n" + receiptLine(state, code, sent)
	} else {
		res.Content[0].Text = body
		// The authoritative receipt, not untrusted page feedback, closes the result.
		res.Content = append(res.Content, contentItem{Type: "text", Text: receiptLine(state, code, sent)})
	}
	return res
}

// jsonLead：文本开头是不是 JSON 数组或对象（逐步结果）。
func jsonLead(text string) bool {
	lead := strings.TrimLeft(text, " \t\r\n")
	return strings.HasPrefix(lead, "[") || strings.HasPrefix(lead, "{")
}

// tracked 是所有工具调用的统一出口：记录本次是否进入发送阶段，并补上回执。
func (s *probeServer) tracked(name string, args map[string]any) callResult {
	before := actionSeq.Load()
	res := s.guardedCall(name, args)
	return withReceipt(name, args, res, actionSeq.Load() != before)
}
