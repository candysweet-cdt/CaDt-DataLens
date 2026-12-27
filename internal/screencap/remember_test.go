package screencap

import (
	"context"
	"testing"
)

// remember_test.go：「记住上次选区」的闭环——页面报上来 → 落到调用方那块屏 → 下一轮只有那块屏的帧带 restore。

// nameOf 是测试里 CallerName 的实现：按 ctx 里存的窗口名回答。
func nameOf(ctx context.Context) string {
	name, _ := ctx.Value(ctxName{}).(string)
	return name
}

// 闭环：报上来的选区按调用方遮罩窗记到它那块屏；下一轮只有那块屏的帧带 restore。
func TestRememberSelectionRoundTrip(t *testing.T) {
	env := newEnv(t)
	env.settings.RememberSelection = true // 缺省关（2026-12-27 起）：这里测的是开着时的闭环
	res, err := env.engine.Begin()
	if err != nil {
		t.Fatal(err)
	}
	byName := env.attachAll(res)
	if err := env.service.ScreenCaptureRememberSelection(withName("capture-2"), 40, 30, 500, 320); err != nil {
		t.Fatalf("记选区失败：%v", err)
	}
	want := CaptureSelection{Device: byName["capture-2"].Device, X: 40, Y: 30, Width: 500, Height: 320}
	if len(env.saved) != 1 || env.saved[0] != want {
		t.Fatalf("落盘的选区 = %+v, want %+v", env.saved, want)
	}
	// 落盘的值下一轮被读回来（LoadSettings 给的就是它）：只有那块屏的帧带 restore。
	env.settings.LastSelection = &env.saved[0]
	if err := env.engine.Dismiss(); err != nil {
		t.Fatal(err)
	}
	env.emitted = nil
	if _, err := env.engine.Begin(); err != nil {
		t.Fatal(err)
	}
	env.bootAll(t, "capture", "capture-2")
	env.engine.Pump()
	if len(env.emitted) != 2 {
		t.Fatalf("应投出两帧，实际 %d", len(env.emitted))
	}
	for _, info := range env.emitted {
		if info.Target == "capture-2" {
			if info.Restore == nil || *info.Restore != (CaptureRestore{40, 30, 500, 320}) {
				t.Fatalf("记下的那块屏应带 restore：%+v", info.Restore)
			}
		} else if info.Restore != nil {
			t.Fatalf("别的屏不该带 restore：%s → %+v", info.Target, info.Restore)
		}
	}
}

// 不是遮罩窗的调用方、没有面积的选区、大得离谱的选区：报错，不写配置。开关关着、宿主没给存储：静默。
func TestRememberSelectionGuards(t *testing.T) {
	env := newEnv(t)
	env.settings.RememberSelection = true
	res, err := env.engine.Begin()
	if err != nil {
		t.Fatal(err)
	}
	env.attachAll(res)

	for _, tc := range []struct {
		name string
		rect [4]int
	}{
		{"没有面积", [4]int{1, 1, 0, 20}},
		{"太窄", [4]int{1, 1, 4, 20}},
		{"大得离谱", [4]int{1, 1, maxPixels + 1, 20}},
		// config.json 可以手改：坐标离谱的（远大于任何显示器）也挡在写盘之前。
		{"坐标离谱", [4]int{1 << 62, 1, 20, 20}},
		{"负得离谱", [4]int{-(1 << 62), 1, 20, 20}},
	} {
		if err := env.service.ScreenCaptureRememberSelection(withName("capture"), tc.rect[0], tc.rect[1], tc.rect[2], tc.rect[3]); err == nil {
			t.Errorf("%s 的选区应报错", tc.name)
		}
	}
	if err := env.service.ScreenCaptureRememberSelection(withName("terminal"), 1, 1, 20, 20); err == nil {
		t.Error("不是遮罩窗的调用方应报错")
	}
	if len(env.saved) != 0 {
		t.Fatalf("坏数据不该落盘：%+v", env.saved)
	}

	// 开关关着：合法的选区也不记（设置页里关掉后不再写配置）。
	env.settings.RememberSelection = false
	if err := env.service.ScreenCaptureRememberSelection(withName("capture"), 1, 1, 20, 20); err != nil || len(env.saved) != 0 {
		t.Fatalf("开关关着应静默不记：err %v saved %+v", err, env.saved)
	}
	env.settings.RememberSelection = true
	if err := env.service.ScreenCaptureRememberSelection(withName("capture"), 1, 1, 20, 20); err != nil || len(env.saved) != 1 {
		t.Fatalf("开关开着应记下：err %v saved %+v", err, env.saved)
	}

	// 宿主没给存储（不支持的平台 / 测试环境）：静默，不报错。
	settings := DefaultSettings()
	_, bare := New(minimalDeps(env.platform, &settings))
	bareRes, err := bare.Begin()
	if err != nil {
		t.Fatal(err)
	}
	bare.Attach("capture", bareRes.Monitors[0].Device, bareRes.Monitors[0])
	if err := bare.RememberSelection(withName("capture"), 1, 1, 20, 20); err != nil {
		t.Fatalf("没有存储时应静默：%v", err)
	}
}
