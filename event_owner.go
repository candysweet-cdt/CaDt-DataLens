package main

// event_owner.go：流式事件的窗口归属路由（登记表在 internal/eventowner）。
//
// 本文件只剩两件与宿主有关的事：绑定方法怎么从 ctx 拿窗口名，以及命中归属后
// 怎么用窗口对象定向发射。表的淘汰策略与载荷取字段都是纯逻辑，随包下沉。
//
// 终端 / 命令 / 运行 / 浏览器标签 / 阅读搜索的输出事件天然带 id。前端在创建资源后
// 调用 RegisterEventOwner(kind, id)（调用方窗口经 ctx 归属）；引擎 emit 时按 id 查
// 归属窗口：命中则用该窗口对象发射（sender=窗口名，其他窗口丢弃）；未命中（创建竞态，
// 事件先于创建返回）仍走应用级广播，由消费端按 id 过滤——与收紧前行为一致。

import (
	"context"
	"datalens/internal/windowreg"
	"github.com/wailsapp/wails/v3/pkg/application"
	"strings"

	"datalens/internal/eventowner"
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

// eventTarget 是定向路由只需要的一件能力：把事件发给这个窗口。
// *application.WebviewWindow 满足它（签名是变参 + bool），测试用假窗口替身（无需起 WebView2）。
type eventTarget interface {
	EmitEvent(event string, data ...any) bool
}

// routeOwned 是路由的可测核心：查归属 → 解析窗口 → 定向发射。
// 任一步缺失返回 false，由调用方回退应用级广播（创建竞态时事件可能先于登记到达）。
// 返回 true 表示已定向投递，调用方不得再广播——这是「只由目标窗口处理」的判据。
func routeOwned[T eventTarget](kind, event string, data any, resolve func(name string) (T, bool), broadcast func(string, ...any)) bool {
	field := "id"
	if kind == "reading" {
		field = "requestID"
	}
	id := eventowner.PayloadString(data, field)
	if id == "" {
		return false
	}
	name, ok := eventowner.Lookup(kind, id)
	if !ok || name == "" {
		return false
	}
	w, ok := resolve(name)
	if !ok {
		return false
	}
	w.EmitEvent(event, data)
	if strings.HasSuffix(event, "-exit") {
		eventowner.Unregister(kind, id)
	}
	return true
}

// routeOwnedEvent 按 id 找归属窗口定向发射；未命中回退应用广播。
func routeOwnedEvent(reg *windowreg.Registry[*application.WebviewWindow], kind, event string, data any) {
	if routeOwned(kind, event, data, func(name string) (*application.WebviewWindow, bool) {
		st := reg.Get(name)
		if st == nil {
			return nil, false
		}
		w := st.Window()
		return w, w != nil
	}, emitAppEvent) {
		return
	}
	emitAppEvent(event, data)
}
