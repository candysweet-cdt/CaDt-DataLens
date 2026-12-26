package screencap

import (
	"context"
	"testing"
)

// cursor_test.go：鼠标指针入图的引擎接线——开关关着走普通抓帧，开了且平台支持时每块屏走带指针的抓帧；
// 平台没有这项能力时开关形同虚设，抓帧照常。Win32 那一侧（画光标、原点换算）在 capture_windows_test.go。

// minimalDeps 是一组只满足 fail-fast 的依赖：给「只想换一个 Platform」的用例用。
func minimalDeps(platform Platform, settings *Settings) Deps {
	return Deps{
		Logf:                func(string, string, ...any) {},
		Platform:            platform,
		CallerName:          nameOf,
		EmitFrame:           func(string, CaptureFrameInfo) {},
		EmitOwner:           func(CaptureOwnerInfo) {},
		LoadSettings:        func() Settings { return *settings },
		ClipboardWriteImage: func([]byte) error { return nil },
		SaveDialog:          func(context.Context, string) (string, error) { return "", nil }, SessionEnded: func() {},
		OverlaysReady: func() {},
	}
}

func TestBeginGrabsWithCursorOnlyWhenEnabled(t *testing.T) {
	env := newEnv(t)
	count := func() (plain, withCursor int) {
		env.platform.mu.Lock()
		defer env.platform.mu.Unlock()
		return env.platform.grabs, env.platform.cursorGrabs
	}
	if _, err := env.engine.Begin(); err != nil {
		t.Fatal(err)
	}
	if plain, cursor := count(); plain != 2 || cursor != 0 {
		t.Fatalf("默认（指针入图关）：抓帧 %d 次，其中带指针 %d 次；应为 2 / 0", plain, cursor)
	}
	if err := env.engine.Dismiss(); err != nil {
		t.Fatal(err)
	}
	env.settings.IncludeCursor = true
	if _, err := env.engine.Begin(); err != nil {
		t.Fatal(err)
	}
	if plain, cursor := count(); plain != 4 || cursor != 2 {
		t.Fatalf("开了指针入图：抓帧 %d 次，其中带指针 %d 次；应为 4 / 2（每块屏一次）", plain, cursor)
	}
}

// plainPlatform 只带 Platform 接口自己的方法：模拟没有 GrabWithCursor 能力的平台实现。
type plainPlatform struct{ Platform }

func TestBeginIgnoresCursorWhenPlatformLacksIt(t *testing.T) {
	env := newEnv(t)
	settings := DefaultSettings()
	settings.IncludeCursor = true
	_, engine := New(minimalDeps(plainPlatform{env.platform}, &settings))
	res, err := engine.Begin()
	if err != nil || len(res.Monitors) != 2 {
		t.Fatalf("平台不支持指针入图时开关不该影响抓帧：res %+v err %v", res, err)
	}
	env.platform.mu.Lock()
	defer env.platform.mu.Unlock()
	if env.platform.cursorGrabs != 0 || env.platform.grabs != 2 {
		t.Fatalf("应只走普通抓帧：grabs %d cursorGrabs %d", env.platform.grabs, env.platform.cursorGrabs)
	}
}
