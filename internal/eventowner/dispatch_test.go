package eventowner

import (
	"reflect"
	"testing"
)

func TestDispatchOwnedEvent(t *testing.T) {
	Register("main", "term", "t1")
	Register("main-2", "reading", "req-9")
	t.Cleanup(func() {
		Unregister("term", "t1")
		Unregister("reading", "req-9")
	})

	for _, tc := range []struct {
		name            string
		kind            string
		event           string
		data            any
		wantOwner       string
		windowAvailable bool
		wantBroadcasts  int
	}{
		{"终端定向投递", "term", "term-output", map[string]string{"id": "t1"}, "main", true, 0},
		{"阅读按请求 ID 投递", "reading", "reading-search", map[string]string{"id": "other", "requestID": "req-9"}, "main-2", true, 0},
		{"载荷缺少 ID", "term", "term-output", map[string]string{"text": "output"}, "", false, 1},
		{"阅读缺少请求 ID", "reading", "reading-search", map[string]string{"id": "req-9"}, "", false, 1},
		{"资源尚未登记", "term", "term-output", map[string]string{"id": "unknown"}, "", false, 1},
		{"归属窗口已关闭", "term", "term-output", map[string]string{"id": "t1"}, "main", false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var ownerCalls []string
			broadcasts := 0
			DispatchOwnedEvent(tc.kind, tc.event, tc.data,
				func(owner, event string, data any) bool {
					ownerCalls = append(ownerCalls, owner)
					if event != tc.event || !reflect.DeepEqual(data, tc.data) {
						t.Fatalf("定向事件 = (%q, %v)，期望 (%q, %v)", event, data, tc.event, tc.data)
					}
					return tc.windowAvailable
				},
				func(event string, args ...any) {
					broadcasts++
					if event != tc.event || !reflect.DeepEqual(args, []any{tc.data}) {
						t.Fatalf("广播事件 = (%q, %v)，期望 (%q, [%v])", event, args, tc.event, tc.data)
					}
				})
			var wantOwnerCalls []string
			if tc.wantOwner != "" {
				wantOwnerCalls = []string{tc.wantOwner}
			}
			if !reflect.DeepEqual(ownerCalls, wantOwnerCalls) || broadcasts != tc.wantBroadcasts {
				t.Fatalf("定向请求 %v，广播 %d 次，期望 %v 和 %d 次", ownerCalls, broadcasts, wantOwnerCalls, tc.wantBroadcasts)
			}
		})
	}
}

func TestDispatchOwnedEventUnregistersAfterExit(t *testing.T) {
	const kind, id, owner = "term", "t-exit", "main"
	Register(owner, kind, id)
	t.Cleanup(func() { Unregister(kind, id) })
	payload := map[string]string{"id": id}

	DispatchOwnedEvent(kind, "term-exit", payload, func(string, string, any) bool {
		if _, ok := Lookup(kind, id); !ok {
			t.Fatal("退出事件投递期间应保留登记")
		}
		return true
	}, func(string, ...any) {
		t.Fatal("退出事件已定向投递，无需广播")
	})
	if _, ok := Lookup(kind, id); ok {
		t.Fatal("退出事件定向投递后应摘除登记")
	}

	broadcasts := 0
	DispatchOwnedEvent(kind, "term-output", payload, func(string, string, any) bool {
		t.Fatal("退出后的事件仍被投递到旧窗口")
		return false
	}, func(string, ...any) { broadcasts++ })
	if broadcasts != 1 {
		t.Fatalf("退出后的事件应广播一次，实际 %d 次", broadcasts)
	}
}

func TestExitFromOldRegistrationCannotRemoveNewOwner(t *testing.T) {
	const id = "term-reopen"
	for _, next := range []string{"new-window", "original"} {
		Register("original", "term", id)
		DispatchOwnedEvent("term", "term-exit", map[string]string{"id": id}, func(_, _ string, _ any) bool {
			Register(next, "term", id)
			return true
		}, func(string, ...any) { t.Fatal("unexpected broadcast") })
		if owner, ok := Lookup("term", id); !ok || owner != next {
			t.Fatalf("new registration was erased: %v %q", ok, owner)
		}
		Unregister("term", id)
	}
}
