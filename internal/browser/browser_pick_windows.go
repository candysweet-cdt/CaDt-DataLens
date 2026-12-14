//go:build windows

package browser

// browser_pick_windows.go：内置浏览器的「页面元素拾取」宿主侧。
//
// 职责三件：
//  1. BrowserStartPick / BrowserStopPick：把前端生成的拾取脚本注册成「每个新文档创建时执行」
//     的初始化脚本（AddScriptToExecuteOnDocumentCreated 的作用域是**所有帧，含跨域 iframe**），
//     并对已存在的顶层文档立即注入一次；收尾时按脚本 id 撤销，避免脚本跟着之后每个新文档跑。
//  2. MessageCallback 入口（browserPageMessage）：只接受 cadt-pick: 前缀、只在拾取态、
//     只接受结构合法的 JSON —— 页面的普通 postMessage 一律丢弃（库会把消息原样回显给页面，
//     站点自己也可能乱发，过滤必须严格）。
//  3. 清理脚本：移除高亮层与监听，让页面立刻恢复可交互。
//
// 已知边界：已存在且**跨域**的 iframe 不会触发 document created，本次拾取选不到它；同源 iframe
// 由顶层拾取脚本递归注入兜住。用户刷新页面后所有帧都会按新文档注入（脚本 install 幂等）。

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

const (
	// browserPickMessagePrefix 页面 → 宿主的拾取消息前缀。改这里必须同步前端
	// editor/views/browser-element-pick-script.ts 的回传逻辑与测试断言。
	browserPickMessagePrefix = "cadt-pick:"
	// browserPickMaxMessageBytes 单条拾取消息上限：多选 + 每元素 600 字符 outerHTML，
	// 8 个元素远小于这个数；超过说明页面在乱发，直接丢弃。
	browserPickMaxMessageBytes = 1 << 20
	// browserPickInjectTimeout 首次注入 / 清理脚本的等待上限。二者都是同步脚本，
	// 正常几毫秒返回；超时只记日志，不回滚拾取态（轮询 / 实时通道会继续工作）。
	browserPickInjectTimeout = 3 * time.Second
)

// browserPickCleanupScript 收尾脚本：撤掉高亮层与事件监听。
// 同源 iframe 由顶层 __cadtPickV1.destroy() 递归清理；跨域子帧的实例随文档销毁，
// 且下次 install 开头会先 destroy 旧实例，不会叠加。
const browserPickCleanupScript = `;(function(){try{var s=window.__cadtPickV1;if(s&&typeof s.destroy==='function')s.destroy();}catch(e){}})();`

// BrowserStartPick 开始一次页面元素拾取。
//
// script 由前端生成（高亮 / 信息卡 / 事件拦截 / 多选 / 框选 / 框架探测 / postMessage 回传），
// 这里只负责注册与首次注入，不解释脚本内容。重复调用会先撤掉上一次注册，避免多份脚本叠加。
func (h *Host) BrowserStartPick(id string, script string) error {
	if strings.TrimSpace(script) == "" {
		return fmt.Errorf("拾取脚本为空")
	}
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		if inst.pickScriptID != "" {
			if err := wvRemoveInitScript(inst.webview, inst.pickScriptID); err != nil {
				inst.logf("WARN", "browser-%s：撤销旧拾取脚本失败（%v）", inst.id, err)
			}
			inst.pickScriptID = ""
		}
		scriptID, err := wvAddInitScript(inst.webview, script)
		if err != nil {
			taskErr = fmt.Errorf("注册拾取脚本失败：%w", err)
			return
		}
		inst.pickScriptID = scriptID
		inst.picking = true
		clearBrowserCue(inst, false)
		// 已存在的顶层文档不会触发 document created：立刻注入一次。
		// 先置 picking 再执行——脚本可能马上回传（例如页面已经有点击在途）。
		handler, err := wvCallExecScriptStart(inst.webview, script)
		if err != nil {
			taskErr = fmt.Errorf("注入拾取脚本失败：%w", err)
			return
		}
		if _, err := handler.waitPump(browserPickInjectTimeout); err != nil {
			inst.logf("WARN", "browser-%s：拾取脚本首次注入未确认（%v）", inst.id, err)
		}
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

// BrowserStopPick 结束拾取：撤销初始化脚本注册 + 在当前文档执行清理脚本。
// 幂等：没有拾取态时只做清理，不报错。
func (h *Host) BrowserStopPick(id string) error {
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil {
			return
		}
		inst.picking = false
		if inst.pickScriptID != "" {
			if err := wvRemoveInitScript(inst.webview, inst.pickScriptID); err != nil {
				inst.logf("WARN", "browser-%s：撤销拾取脚本失败（%v）", inst.id, err)
			}
			inst.pickScriptID = ""
		}
		handler, err := wvCallExecScriptStart(inst.webview, browserPickCleanupScript)
		if err != nil {
			inst.logf("WARN", "browser-%s：清理拾取脚本失败（%v）", inst.id, err)
			return
		}
		if _, err := handler.waitPump(browserPickInjectTimeout); err != nil {
			inst.logf("WARN", "browser-%s：清理拾取脚本未确认（%v）", inst.id, err)
		}
	})
	return jobErr
}

// browserPageMessage 处理页面 → 宿主的 WebMessage。
// 只在拾取态接受带前缀的合法载荷；其余消息（含站点自己的 postMessage）静默丢弃。
// 运行在宿主线程的 COM 回调里（browserCreateOnHost 已用 browserCallbackGuard 兜 panic）。
func browserPageMessage(inst *browserInstance, message string) {
	if inst == nil || !inst.picking {
		return
	}
	payload, ok := browserPickPayload(message)
	if !ok {
		return
	}
	if inst.emit == nil {
		return
	}
	inst.emit("browser-pick", map[string]interface{}{"id": inst.id, "payload": payload})
}

// browserPickPayload 解析拾取消息，纯函数（不读实例状态，便于表驱动测试）。
//
// 形状约定（与前端注入脚本一致）：
//
//	"cadt-pick:" + {"picks":[{"selector":…,…}], "page":{…}}
//
// 校验：前缀、长度、JSON 对象、picks 为非空数组。其余一律拒收。
func browserPickPayload(message string) (map[string]interface{}, bool) {
	if !strings.HasPrefix(message, browserPickMessagePrefix) {
		return nil, false
	}
	raw := strings.TrimPrefix(message, browserPickMessagePrefix)
	if raw == "" || len(raw) > browserPickMaxMessageBytes {
		return nil, false
	}
	var payload map[string]interface{}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		return nil, false
	}
	picks, _ := payload["picks"].([]interface{})
	if len(picks) == 0 {
		return nil, false
	}
	return payload, true
}
