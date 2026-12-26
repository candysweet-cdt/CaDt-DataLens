package tray

import (
	"os"
	"strings"
	"testing"
)

// TestTrayMenuItems 右键菜单的组成：截图项只在宿主给了回调时才出现，前后各一条分隔线；
// 命令 id 两两不同（窗口过程按 id 分发，撞了就会点一项跑两项）。
func TestTrayMenuItems(t *testing.T) {
	plain := trayMenuItems(Options{OnShow: func() {}, OnQuit: func() {}})
	if len(plain) != 3 {
		t.Fatalf("没有截图回调时菜单应是「显示主窗口 │ 退出」三项，got %+v", plain)
	}
	if plain[0].id != menuShowID || plain[0].label != "显示主窗口" || plain[1].id != 0 {
		t.Fatalf("前两项不对：%+v", plain[:2])
	}
	if last := plain[2]; last.id != menuQuitID || last.label != "退出 CaDt-DataLens" {
		t.Fatalf("末项不对：%+v", last)
	}
	withCapture := trayMenuItems(Options{OnCapture: func() {}})
	if len(withCapture) != 5 {
		t.Fatalf("有截图回调时菜单应是五项，got %+v", withCapture)
	}
	if shot := withCapture[2]; shot.id != menuCaptureID || shot.label != "屏幕截图" {
		t.Fatalf("截图项不对：%+v", shot)
	}
	if withCapture[3].id != 0 {
		t.Fatalf("截图项后面应是一条分隔线：%+v", withCapture[3])
	}
	if withCapture[0] != plain[0] || withCapture[4] != plain[2] {
		t.Fatalf("加了截图项不该动其它项：%+v vs %+v", withCapture, plain)
	}
	seen := map[uintptr]string{}
	for _, item := range withCapture {
		if item.id == 0 {
			continue
		}
		if other, clash := seen[item.id]; clash {
			t.Fatalf("命令 id %d 被 %q 与 %q 共用", item.id, other, item.label)
		}
		seen[item.id] = item.label
	}
}

// TestTrayMenuIdsAreDispatched 每个菜单项的命令 id 都要在窗口过程里有对应的 case——菜单里出了项、
// 分发里没有 case，点了就是没反应（Windows 专属代码没法在别的平台跑，这里对账源码）。
func TestTrayMenuIdsAreDispatched(t *testing.T) {
	raw, err := os.ReadFile("tray_windows.go")
	if err != nil {
		t.Skip("没有 Windows 实现，跳过分发对账：", err)
	}
	src := string(raw)
	for _, item := range trayMenuItems(Options{OnCapture: func() {}}) {
		if item.id == 0 {
			continue
		}
		name := map[uintptr]string{menuShowID: "menuShowID", menuCaptureID: "menuCaptureID", menuQuitID: "menuQuitID"}[item.id]
		if name == "" || !strings.Contains(src, "case "+name+":") {
			t.Errorf("菜单项 %q（id %d）在窗口过程里没有对应的 case", item.label, item.id)
		}
	}
}
