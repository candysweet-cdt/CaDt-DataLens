package main

// event_owner_test.go：归属登记的宿主侧语义 + 定向路由。
//
// 前半段守「拿不到调用方窗口时不登记」——没有它，无窗口上下文的登记会污染归属表，
// 把事件定向到错误窗口。后半段补路由语义：routeOwnedEvent 直接吃
// *application.WebviewWindow，单测起不了 WebView2，所以路由核心抽成泛型 routeOwned，
// 用假窗口替身验证「只由目标窗口处理」。

import (
	"testing"

	"datalens/internal/eventowner"
)

func TestRegisterEventOwnerNeedsWindow(t *testing.T) {
	// 无窗口上下文：stateForCaller 回退主窗口；没有主窗口时记空，不 panic。
	if err := (&App{}).RegisterEventOwner(nil, "term", "t1"); err != nil {
		t.Fatal(err)
	}
	if err := (&App{}).UnregisterEventOwner(nil, "term", "t1"); err != nil {
		t.Fatal(err)
	}
}

type fakeEventWindow struct {
	events []string
	data   []any
}

func (f *fakeEventWindow) EmitEvent(event string, data ...any) bool {
	f.events = append(f.events, event)
	f.data = append(f.data, data...)
	return true
}

func fakeResolver(windows map[string]*fakeEventWindow) func(string) (*fakeEventWindow, bool) {
	return func(name string) (*fakeEventWindow, bool) {
		w, ok := windows[name]
		return w, ok
	}
}

func TestRouteOwnedTargetsOnlyOwnerWindow(t *testing.T) {
	eventowner.Reset()
	t.Cleanup(eventowner.Reset)
	eventowner.Register("win-A", "term", "t1")

	wA, wB := &fakeEventWindow{}, &fakeEventWindow{}
	broadcast := 0
	ok := routeOwned("term", "term-output", map[string]string{"id": "t1"},
		fakeResolver(map[string]*fakeEventWindow{"win-A": wA, "win-B": wB}),
		func(string, ...any) { broadcast++ })

	if !ok {
		t.Fatal("已登记的事件应定向投递")
	}
	if len(wA.events) != 1 || wA.events[0] != "term-output" {
		t.Fatalf("归属窗口应收到 1 条事件，实际 %v", wA.events)
	}
	if len(wB.events) != 0 {
		t.Fatalf("非归属窗口不应收到事件，实际 %v", wB.events)
	}
	if broadcast != 0 {
		t.Fatalf("定向投递后不得再广播，实际广播 %d 次", broadcast)
	}
}

func TestRouteOwnedFallsBackWhenUnregistered(t *testing.T) {
	eventowner.Reset()
	t.Cleanup(eventowner.Reset)

	cases := []struct {
		name string
		kind string
		data any
	}{
		{"未登记的 id", "term", map[string]string{"id": "unknown"}},
		{"载荷没有 id", "term", map[string]string{"other": "x"}},
		{"reading 只认 requestID", "reading", map[string]string{"id": "r1"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := &fakeEventWindow{}
			ok := routeOwned(c.kind, "term-output", c.data,
				fakeResolver(map[string]*fakeEventWindow{"win-A": w}),
				func(string, ...any) {})
			if ok {
				t.Fatal("不应定向投递")
			}
			if len(w.events) != 0 {
				t.Fatalf("任何窗口都不该收到事件，实际 %v", w.events)
			}
		})
	}
}

func TestRouteOwnedReadingUsesRequestID(t *testing.T) {
	eventowner.Reset()
	t.Cleanup(eventowner.Reset)
	eventowner.Register("win-A", "reading", "req-9")

	wA := &fakeEventWindow{}
	ok := routeOwned("reading", "reading-search", map[string]string{"requestID": "req-9"},
		fakeResolver(map[string]*fakeEventWindow{"win-A": wA}),
		func(string, ...any) {})
	if !ok || len(wA.events) != 1 {
		t.Fatalf("reading 应按 requestID 定向投递，ok=%v events=%v", ok, wA.events)
	}
}

func TestRouteOwnedExitUnregisters(t *testing.T) {
	eventowner.Reset()
	t.Cleanup(eventowner.Reset)
	eventowner.Register("win-A", "term", "t2")

	wA := &fakeEventWindow{}
	assign := fakeResolver(map[string]*fakeEventWindow{"win-A": wA})
	if ok := routeOwned("term", "term-exit", map[string]string{"id": "t2"}, assign, func(string, ...any) {}); !ok {
		t.Fatal("exit 事件应先定向投递")
	}
	if _, ok := eventowner.Lookup("term", "t2"); ok {
		t.Fatal("exit 投递后应注销登记")
	}
	// 同 id 再来（创建竞态或陈旧事件）必须回退广播，不能再打给旧窗口。
	if ok := routeOwned("term", "term-output", map[string]string{"id": "t2"}, assign, func(string, ...any) {}); ok {
		t.Fatal("注销后不应再定向投递")
	}
	if len(wA.events) != 1 {
		t.Fatalf("旧窗口只应收到那条 exit，实际 %v", wA.events)
	}
}
