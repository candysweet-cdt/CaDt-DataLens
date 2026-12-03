package main

// wipeguard_watch_test.go：wipe-guard 多根监听绑定与「工作区已打开过」账本的绑定面。
//
// 多窗口共享监听及退订的回归用例在 internal/watch。

import (
	"context"
	"path/filepath"
	"testing"

	"datalens/internal/watch"
	"datalens/internal/workspacemark"
)

func TestWatchWipeguardRootValidation(t *testing.T) {
	app := &App{Watcher: watch.NewWatcher(watch.Deps{})}
	t.Cleanup(app.Watcher.UnwatchAll)
	ctx := context.Background()
	if err := app.WatchWipeguardRoot(ctx, "  "); err == nil {
		t.Fatal("空根应报错")
	}
	if err := app.WatchWipeguardRoot(ctx, filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Fatal("不存在的目录应报错")
	}
	// 同一目录不同拼写，重复订阅幂等。
	root := t.TempDir()
	if err := app.WatchWipeguardRoot(ctx, root); err != nil {
		t.Fatalf("订阅失败：%v", err)
	}
	if err := app.WatchWipeguardRoot(ctx, filepath.ToSlash(root)+"/"); err != nil {
		t.Fatalf("同目录不同拼写应幂等：%v", err)
	}
	// 注销幂等：未知根与空根都静默
	if err := app.UnwatchWipeguardRoot(ctx, root); err != nil {
		t.Fatal(err)
	}
	if err := app.UnwatchWipeguardRoot(ctx, ""); err != nil {
		t.Fatalf("空根注销应静默返回 nil：%v", err)
	}
}

func TestWorkspaceMarkOpenedBinding(t *testing.T) {
	workspacemark.Reset()
	app := &App{workspaceMarkService: &workspacemark.Service{}}
	dir := t.TempDir()
	if !app.WorkspaceMarkOpened(dir) {
		t.Fatal("首次应返回 true")
	}
	if app.WorkspaceMarkOpened(dir) {
		t.Fatal("重复应返回 false")
	}
	if app.WorkspaceMarkOpened("") {
		t.Fatal("空路径应返回 false")
	}
	// 归一化：分隔符/尾斜杠/大小写同一份
	if app.WorkspaceMarkOpened(filepath.ToSlash(dir) + "/") {
		t.Fatal("归一化后应视为已打开")
	}
}
