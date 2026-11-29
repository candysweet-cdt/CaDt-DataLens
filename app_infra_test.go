package main

// app_infra_test.go：应用级基础设施（app_infra.go：应用数据目录 + 日志绑定）的表驱动测试。
// 由 appdata_test.go + logging_test.go 合并而来（源文件 2026-11-24 已合并）。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"datalens/internal/applog"
)

// ---- 应用数据目录（原 appdata_test.go）----

func TestAppDataPathsUnderCandySweet(t *testing.T) {
	base := t.TempDir()
	t.Setenv("AppData", base)

	root := appDataRoot()
	wantRoot := filepath.Join(base, "CandySweet", "CaDt-DataLens")
	if root != wantRoot {
		t.Fatalf("应用数据根目录不符: %q != %q", root, wantRoot)
	}
	if appDataRootAt("") != "" {
		t.Fatal("空配置目录应返回空路径")
	}
	if got, want := webviewDataPath(), filepath.Join(wantRoot, "WebView2"); got != want {
		t.Fatalf("WebView2 路径不符: %q != %q", got, want)
	}

	app := NewApp()
	if got := app.GetPluginsPathMode(); got != "appdata" {
		t.Fatalf("默认插件目录模式 = %q, want appdata", got)
	}
	if err := app.SetPluginsPathMode("portable"); err != nil {
		t.Fatalf("SetPluginsPathMode: %v", err)
	}
	if got := app.GetPluginsPathMode(); got != "portable" {
		t.Fatalf("GetPluginsPathMode = %q, want portable", got)
	}
	if err := app.SetPluginsPathMode("appdata"); err != nil {
		t.Fatalf("SetPluginsPathMode: %v", err)
	}
	if got := app.GetPluginsPathMode(); got != "appdata" {
		t.Fatalf("GetPluginsPathMode = %q, want appdata", got)
	}
	pluginsDir, err := app.GetPluginsDir()
	if err != nil {
		t.Fatalf("GetPluginsDir: %v", err)
	}
	if want := filepath.Join(wantRoot, "plugins"); pluginsDir != want {
		t.Fatalf("appdata 插件目录不符: %q != %q", pluginsDir, want)
	}

	// 后端配置确实写进统一目录
	if err := app.SetOpenMode("window"); err != nil {
		t.Fatalf("SetOpenMode: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(wantRoot, "config.json"))
	if err != nil {
		t.Fatalf("config.json 未写入统一目录: %v", err)
	}
	if len(raw) == 0 {
		t.Fatal("config.json 为空")
	}
}

// ---- 日志（原 logging_test.go）----

func TestLogFrontendLevelGate(t *testing.T) {
	path, err := applog.OpenAt(t.TempDir())
	if err != nil {
		t.Fatalf("OpenAt: %v", err)
	}
	defer applog.Close()
	defer applog.SetDevMode(false)

	applog.SetDevMode(false)
	app := &App{}
	app.LogFrontend("info", "隐藏的 info")
	app.LogFrontend("debug", "隐藏的 debug")
	app.LogFrontend("warning", "保留的警告")
	app.LogFrontend("error", "保留的错误")
	raw, _ := os.ReadFile(path)
	text := string(raw)
	if strings.Contains(text, "隐藏的") {
		t.Fatalf("开发者模式关闭时不应记录 info/debug：\n%s", text)
	}
	if !strings.Contains(text, "[WARN] 保留的警告") || !strings.Contains(text, "[ERROR] 保留的错误") {
		t.Fatalf("警告/错误应始终记录：\n%s", text)
	}

	applog.SetDevMode(true)
	app.LogFrontend("info", "可见的 info")
	app.LogFrontend("debug", "可见的 debug")
	raw, _ = os.ReadFile(path)
	text = string(raw)
	if !strings.Contains(text, "[INFO] 可见的 info") || !strings.Contains(text, "[DEBUG] 可见的 debug") {
		t.Fatalf("开发者模式开启后应记录 info/debug：\n%s", text)
	}
	if got := app.GetDeveloperMode(); !got {
		t.Fatal("GetDeveloperMode 应返回 true")
	}
}
