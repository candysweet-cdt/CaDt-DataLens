package main

// window_factory_test.go：建窗路径里不依赖 Wails/桌面的纯逻辑测试。
// 包括外部拖放载荷收敛与窗口策略到 Wails 参数的适配。
//
// 关注两件事：① 没有落点信息时不能凭空造 target（前端会因此误判成「编辑区打开」）；
// ② 只透传 data-drop-* 属性——落点元素常常是 body 或整块面板，别的属性没有理由进 WebView。

import (
	"reflect"
	"runtime"
	"testing"

	"datalens/internal/windowgeom"
	"datalens/internal/windowreg"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestFileDropEventPayload(t *testing.T) {
	cases := []struct {
		name    string
		files   []string
		details *application.DropTargetDetails
		want    map[string]any
	}{
		{
			name:  "无落点信息只给文件名",
			files: []string{`D:\work\a.json`},
			want:  map[string]any{"filenames": []string{`D:\work\a.json`}},
		},
		{
			name:  "落点在文件树目录行",
			files: []string{`D:\src\a.png`, `D:\src\b.png`},
			details: &application.DropTargetDetails{
				X: 120, Y: 240,
				ElementID: "",
				ClassList: []string{"sb-row", "sb-dir"},
				Attributes: map[string]string{
					"data-file-drop-target": "files",
					"data-drop-dir":         `D:\work\docs`,
					"class":                 "sb-row sb-dir",
					"data-path":             `D:\work\docs`,
				},
			},
			want: map[string]any{
				"filenames": []string{`D:\src\a.png`, `D:\src\b.png`},
				"x":         120,
				"y":         240,
				"target":    "files",
				"attrs":     map[string]string{"data-drop-dir": `D:\work\docs`},
			},
		},
		{
			name:  "落点在编辑区（无 data-drop-* 附件属性）",
			files: []string{`D:\work\a.md`},
			details: &application.DropTargetDetails{
				X: 10, Y: 20,
				Attributes: map[string]string{"data-file-drop-target": "editor", "id": "editor-area"},
			},
			want: map[string]any{
				"filenames": []string{`D:\work\a.md`},
				"x":         10,
				"y":         20,
				"target":    "editor",
				"attrs":     map[string]string{},
			},
		},
		{
			name:    "落点元素没有约定属性时 target 为空串（前端按无落点处理）",
			files:   []string{`D:\work\a.md`},
			details: &application.DropTargetDetails{X: 0, Y: 0, Attributes: map[string]string{"class": "x"}},
			want: map[string]any{
				"filenames": []string{`D:\work\a.md`},
				"x":         0,
				"y":         0,
				"target":    "",
				"attrs":     map[string]string{},
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := fileDropEventPayload(tc.files, tc.details)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("payload 不符：\n got=%#v\nwant=%#v", got, tc.want)
			}
		})
	}
}

func TestFileDropEventPayloadCopiesFilenames(t *testing.T) {
	files := []string{`D:\a.txt`}
	got := fileDropEventPayload(files, nil)
	files[0] = `D:\b.txt`
	out, _ := got["filenames"].([]string)
	if out[0] != `D:\a.txt` {
		t.Fatalf("载荷应复制切片，不受调用方后续修改影响：%v", out)
	}
}

func TestLightEditorUsesCustomFrame(t *testing.T) {
	l := windowOptionsFor(windowSpec{Name: "light-1", Mode: windowreg.ModeLightEdit}, windowgeom.Rect{}, false)
	if !l.Frameless || l.URL != "/light-edit.html" || l.Windows.HiddenOnTaskbar || !l.EnableFileDrop {
		t.Fatalf("light editor options: %+v", l)
	}
}

func TestSettingsWindowEntry(t *testing.T) {
	for _, tc := range []struct {
		mode windowreg.Mode
		url  string
	}{
		{windowreg.ModeSettings, "/settings.html"},
		{windowreg.ModeLight, "/light-view.html"},
		{windowreg.ModeLightEdit, "/light-edit.html"},
		{windowreg.ModePreview, "/preview.html"},
		{windowreg.ModeDiff, "/diff.html"},
		{windowreg.ModeTerminal, "/terminal.html"},
		{windowreg.ModeDebug, "/debug-console.html"},
		{windowreg.ModeMonitor, "/monitor.html"},
		{windowreg.ModeFloat, "/"},
		{windowreg.ModeMain, "/"},
		{windowreg.ModeMemo, "/memo.html"},
	} {
		opts := windowOptionsFor(windowSpec{Mode: tc.mode}, windowgeom.Rect{}, false)
		if opts.URL != tc.url || !opts.Hidden || !opts.Frameless {
			t.Fatalf("%s: URL=%q hidden=%v", tc.mode, opts.URL, opts.Hidden)
		}
	}
	// 便签默认走独立入口；设置窗默认走与主窗口完全一致的 /settings.html 设置模式。
	// 本函数同时校验 URL 及工厂的隐藏/无边框约定。
	if !windowreg.UseStandaloneMemoEntry() || windowreg.UseStandaloneSettingsEntry() || windowreg.SettingsBootURL() != "/settings.html" {
		t.Fatalf("默认入口：memo standalone=%v，settings URL=%q", windowreg.UseStandaloneMemoEntry(), windowreg.SettingsBootURL())
	}
}

// 模拟 Wails 的一次性首帧处理，不需要打开桌面。先记录 runtime/事件分派，
// 再依据标记决定是否重复显隐。若回调被替换后没有还原，第二次会错误地跳过。
func TestIndependentPaintNavigation(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows WebView2 only")
	}
	type controller struct {
		NavigationCompletedCallback func(*int, *int)
	}
	type host struct {
		webviewNavigationCompleted bool
		showRequested              bool
		chromium                   *controller
	}
	for _, tc := range []struct {
		name                         string
		requested, completed, during bool
	}{
		{name: "首次隐藏导航"},
		{name: "安装前已显示", requested: true},
		{name: "安装前已完成", completed: true},
		{name: "等待时已经请求显示", during: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := host{tc.completed, tc.requested, &controller{}}
			var calls, pulses int
			h.chromium.NavigationCompletedCallback = func(sender, event *int) {
				if sender != &calls || event != &pulses {
					t.Fatal("导航回调参数被改写")
				}
				calls++
				if !h.webviewNavigationCompleted {
					pulses++
					h.webviewNavigationCompleted = true
				}
			}
			installed := skipInitialVisibilityPulse(reflect.ValueOf(&h).Elem())
			if installed != (!tc.requested && !tc.completed) || h.webviewNavigationCompleted != tc.completed {
				t.Fatal("安装条件错误或提前标记了完成")
			}
			h.showRequested = tc.requested || tc.during
			h.chromium.NavigationCompletedCallback(&calls, &pulses)
			if calls != 1 || !h.webviewNavigationCompleted || (pulses == 1) != h.showRequested {
				t.Fatalf("首次导航 calls=%d pulses=%d", calls, pulses)
			}
			h.showRequested = false
			h.webviewNavigationCompleted = false
			before := pulses
			h.chromium.NavigationCompletedCallback(&calls, &pulses)
			if calls != 2 || pulses != before+1 {
				t.Fatal("没有还原原回调")
			}
		})
	}
	for _, changed := range []any{nil, 0, struct{}{}, &host{}, &host{chromium: &controller{}}} {
		if skipInitialVisibilityPulse(reflect.Indirect(reflect.ValueOf(changed))) {
			t.Fatal("结构不匹配或回调为空时必须退出")
		}
	}
}

func TestWindowModeOptionsAndBounds(t *testing.T) {
	d := windowOptionsFor(windowSpec{Name: "debug", Mode: windowModeDebug}, windowgeom.Rect{}, false)
	if !d.Windows.HiddenOnTaskbar || d.AlwaysOnTop || d.Width != 780 || d.Height != 460 {
		t.Fatalf("debug options: %+v", d)
	}
	saved := windowgeom.Rect{X: 12, Y: 30, Width: 650, Height: 720}
	m := windowOptionsFor(windowSpec{Name: "memo", Mode: windowModeMemo}, saved, true)
	if !m.AlwaysOnTop || m.Windows.HiddenOnTaskbar || m.MinWidth != 300 || m.MinHeight != 360 || m.InitialPosition != application.WindowXY || m.X != saved.X || m.Y != saved.Y || m.Width != saved.Width || m.Height != saved.Height {
		t.Fatalf("restored memo: %+v", m)
	}
}
