package main

// event_owner.go：连接 Wails 的窗口归属绑定与流式事件出口。
// internal/eventowner 负责查归属、选择定向投递或广播，并清理结束的登记。

import (
	"context"

	"datalens/internal/eventowner"
	"datalens/internal/windowreg"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// RegisterEventOwner 登记资源 id 属于调用方窗口。
func (a *App) RegisterEventOwner(ctx context.Context, kind, id string) error {
	eventowner.Register(callerWindowName(ctx), kind, id)
	return nil
}

// UnregisterEventOwner 摘除登记（阅读搜索等一次性请求结束时调用）。
func (a *App) UnregisterEventOwner(ctx context.Context, kind, id string) error {
	eventowner.Unregister(kind, id)
	return nil
}

// routeOwnedEvent 提供窗口级发射和应用级广播。
func routeOwnedEvent(reg *windowreg.Registry[*application.WebviewWindow], kind, event string, data any) {
	eventowner.DispatchOwnedEvent(kind, event, data, func(name, event string, data any) bool {
		st := reg.Get(name)
		if st == nil {
			return false
		}
		w := st.Window()
		if w == nil {
			return false
		}
		// Wails 的返回值表示事件被钩子取消；回退只取决于窗口是否可用。
		w.EmitEvent(event, data)
		return true
	}, emitAppEvent)
}
