package main

// window_factory_test.go：建窗路径里不依赖 Wails/桌面的纯逻辑测试。
// 包括外部拖放载荷收敛与窗口策略到 Wails 参数的适配。
//
// 关注两件事：① 没有落点信息时不能凭空造 target（前端会因此误判成「编辑区打开」）；
// ② 只透传 data-drop-* 属性——落点元素常常是 body 或整块面板，别的属性没有理由进 WebView。

import (
	"reflect"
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
		{windowreg.ModeMain, "/"},
		{windowreg.ModeMemo, "/"},
	} {
		opts := windowOptionsFor(windowSpec{Mode: tc.mode}, windowgeom.Rect{}, false)
		if opts.URL != tc.url || !opts.Hidden {
			t.Fatalf("%s: URL=%q hidden=%v", tc.mode, opts.URL, opts.Hidden)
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
