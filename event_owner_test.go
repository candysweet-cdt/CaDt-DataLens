package main

// event_owner_test.go：验证 Wails 绑定从调用上下文识别事件归属。
import (
	"context"
	"testing"

	"datalens/internal/eventowner"
)

func TestRegisterEventOwnerNeedsWindow(t *testing.T) {
	const id = "binding-without-window"
	t.Cleanup(func() { eventowner.Unregister("term", id) })

	app := &App{}
	if err := app.RegisterEventOwner(context.Background(), "term", id); err != nil {
		t.Fatal(err)
	}
	if owner, ok := eventowner.Lookup("term", id); ok {
		t.Fatalf("无调用窗口时不应登记归属，实际为 %q", owner)
	}
	if err := app.UnregisterEventOwner(context.Background(), "term", id); err != nil {
		t.Fatal(err)
	}
}
