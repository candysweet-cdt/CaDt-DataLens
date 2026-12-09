// bridge_app.go：跨 harness 消息信箱的 Wails 薄绑定（引擎在 internal/bridgembox）。
//
// 绑定面只有四个：BridgeTake / BridgeAck / BridgeOutbound / BridgeSetEnabled。
// 不放 BridgeDeliver——外部进程调不到绑定，且 Deliver 写的目录与 Take 扫描方向相反
// （方案 docs/unfinished-plans/cross-harness-session-bridge.md §6 纪律）。
// owner 一律由 callerWindowName 解析，前端不能传窗口名（否则等于给它伪造归属的能力）。
package main

import (
	"context"
	"errors"

	"datalens/internal/bridgembox"
	"datalens/internal/webtools"
)

// emitBridgeWake 是周期扫描命中待处理消息时的唤醒事件：与 ResourceWatcher 的
// resource-changed 载荷同形，前端复用同一个入口（kind 相同，key 固定 sweep）。
func emitBridgeWake(kind, key string) {
	emitAppEvent("resource-changed", map[string]any{
		"kind":     kind,
		"key":      key,
		"paths":    []string{},
		"overflow": false,
	})
}

// ensureBridgeOwner 在窗口创建时按配置补注册（冷启动 / 新开窗口都走这条）。
// 配置读不到或没开就什么都不做——开关真源在 Go 侧，前端只是镜像。
func (a *App) ensureBridgeOwner(owner string) {
	if a.bridgeBox == nil || owner == "" {
		return
	}
	cfg, err := webtools.LoadDefaultConfig()
	if err != nil {
		writeAppLog("warn", "读取跨 harness 信箱开关失败：%v", err)
		return
	}
	if !cfg.BridgeMailboxEnabled {
		return
	}
	if err := a.bridgeBox.SetEnabled(true, owner); err != nil {
		writeAppLog("warn", "启用跨 harness 信箱失败（%s）：%v", owner, err)
	}
}

// BridgeTake 认领属于本窗口会话的消息。ownedSessionIDs 传空 = 不认领（安全默认）。
func (a *App) BridgeTake(ownedSessionIDs []string) ([]bridgembox.Message, error) {
	if a.bridgeBox == nil {
		return nil, errors.New("跨 harness 信箱未初始化")
	}
	return a.bridgeBox.Take(ownedSessionIDs)
}

// BridgeAck 写回执并释放认领；没有对应 claim 时只写回执，不删消息。
func (a *App) BridgeAck(id, status string) error {
	if a.bridgeBox == nil {
		return errors.New("跨 harness 信箱未初始化")
	}
	return a.bridgeBox.Ack(id, status)
}

// BridgeOutbound 把会话产出写成一条出站消息（供外部适配器消费）。
// fromSession 是来源会话 id：适配器据此把对方的回答投回正确的会话（缺了它出站只能单向）。
func (a *App) BridgeOutbound(participant, content, replyTo, fromSession string) error {
	if a.bridgeBox == nil {
		return errors.New("跨 harness 信箱未初始化")
	}
	return a.bridgeBox.Outbound(participant, content, replyTo, fromSession)
}

// BridgeSetEnabled 切开关：先落盘（真源 external-tools.json），再切本窗口的监听与扫描。
// 落盘成功但监听注册失败时回滚落盘，避免「配置说开着、实际不工作」。
func (a *App) BridgeSetEnabled(ctx context.Context, enabled bool) error {
	if a.bridgeBox == nil {
		return errors.New("跨 harness 信箱未初始化")
	}
	owner := callerWindowName(ctx)
	if err := webtools.SetBridgeMailboxEnabled(enabled); err != nil {
		return err
	}
	if err := a.bridgeBox.SetEnabled(enabled, owner); err != nil {
		if rerr := webtools.SetBridgeMailboxEnabled(!enabled); rerr != nil {
			writeAppLog("warn", "回滚跨 harness 信箱开关失败：%v", rerr)
		}
		return err
	}
	return nil
}
