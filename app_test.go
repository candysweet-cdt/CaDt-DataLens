package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"datalens/internal/appconfig"
	"datalens/internal/bridgembox"
	"datalens/internal/toolsettings"
)

// ===== 打开模式测试 =====
func TestOpenModeConfig(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	app := NewApp()
	if got := appconfig.OpenMode(); got != "tab" {
		t.Fatalf("default open mode = %q, want tab", got)
	}
	if err := app.SetOpenMode("window"); err != nil {
		t.Fatal(err)
	}
	// 用户裁定：「一个文件一个窗口」在 v3 一进程多窗口下会造成同工作区
	// 双开，已禁用——写入 window 后读取一律回落 tab（appconfig.Read 归一化）。
	if got := appconfig.OpenMode(); got != "tab" {
		t.Fatalf("open mode = %q, want tab (window disabled)", got)
	}
	// P2：窗口打开模式不再另起进程，所有模式共用同一单实例 ID（由 secondInstance 决定开窗）。
	if got := uniqueIDForLaunch(); got != "cadt-datalens-7f3a9c21" {
		t.Fatalf("window mode unique ID = %q, want shared single-instance id", got)
	}
	if err := app.SetOpenMode("tab"); err != nil {
		t.Fatal(err)
	}
	if got := appconfig.OpenMode(); got != "tab" {
		t.Fatalf("open mode = %q, want tab", got)
	}
}

func mustSelfPath(t *testing.T) string {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return exe
}

// ===== 窗口与版本测试 =====
func TestOpenDirInNewWindowValidation(t *testing.T) {
	app := NewApp()
	if err := app.OpenDirInNewWindow(""); err == nil {
		t.Fatal("空目录应报错")
	}
	if err := app.OpenDirInNewWindow(mustSelfPath(t)); err == nil {
		t.Fatal("exe 是文件不是目录，应报错")
	}
	if err := app.OpenDirInNewWindow(filepath.Join(t.TempDir(), "no-such-dir")); err == nil {
		t.Fatal("不存在的目录应报错")
	}
	// 有效目录会真的拉起进程，这里只验证参数校验路径，不触发启动。
}

// 版本号只有一个真源：app_core.go 的 appVersion。其余几处是不同构建阶段的输入，互相读不到：
// build/windows/info.json（wails3 generate syso → exe 的 PE 版本资源）、wails_tools.nsh
// （NSIS 的 !define → 安装包版本与注册表 DisplayVersion）、build/config.yml（update build-assets
// 的模板源，会回灌前两者）、wails.json（v2 遗留，本项目作回退源与约定）。同步工具是
// scripts/sync-version.mjs；这里逐处校验，漏改等于发出去一个版本号错的安装包。
func TestVersionFilesInSync(t *testing.T) {
	want := strings.TrimPrefix(appVersion, "v")
	if want == appVersion || strings.Count(want, ".") != 2 {
		t.Fatalf("appVersion=%q 必须是 vX.Y.Z（其余几处写去掉 v 的 X.Y.Z）", appVersion)
	}

	readJSON := func(path string, dst any) {
		t.Helper()
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, dst); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
	}

	got := map[string]string{}
	var wailsCfg struct {
		Info struct {
			ProductVersion string `json:"productVersion"`
		} `json:"info"`
	}
	readJSON("wails.json", &wailsCfg)
	got["wails.json info.productVersion"] = wailsCfg.Info.ProductVersion

	var infoCfg struct {
		Fixed struct {
			FileVersion    string `json:"file_version"`
			ProductVersion string `json:"product_version"`
		} `json:"fixed"`
		Info map[string]struct {
			FileVersion    string `json:"FileVersion"`
			ProductVersion string `json:"ProductVersion"`
		} `json:"info"`
	}
	readJSON("build/windows/info.json", &infoCfg)
	got["build/windows/info.json fixed.file_version"] = infoCfg.Fixed.FileVersion
	got["build/windows/info.json fixed.product_version"] = infoCfg.Fixed.ProductVersion
	if win, ok := infoCfg.Info["0409"]; ok {
		got["build/windows/info.json info.0409.FileVersion"] = win.FileVersion
		got["build/windows/info.json info.0409.ProductVersion"] = win.ProductVersion
	} else {
		t.Error("build/windows/info.json 缺少 info.0409 资源块")
	}

	nsh, err := os.ReadFile("build/windows/installer/wails_tools.nsh")
	if err != nil {
		t.Fatal(err)
	}
	if m := regexp.MustCompile(`!define\s+INFO_PRODUCTVERSION\s+"([^"]+)"`).FindSubmatch(nsh); m != nil {
		got["build/windows/installer/wails_tools.nsh INFO_PRODUCTVERSION"] = string(m[1])
	} else {
		t.Error("wails_tools.nsh 里找不到 INFO_PRODUCTVERSION 定义")
	}

	yml, err := os.ReadFile("build/config.yml")
	if err != nil {
		t.Fatal(err)
	}
	if m := regexp.MustCompile(`(?m)^  version:\s+"([^"]+)"`).FindSubmatch(yml); m != nil {
		got["build/config.yml info.version"] = string(m[1])
	} else {
		t.Error("build/config.yml 里找不到 info.version")
	}

	if len(got) != 7 {
		t.Fatalf("应校验 7 处版本字段，实际 %d 处：%v", len(got), got)
	}
	for where, v := range got {
		if v != want {
			t.Errorf("%s = %q，与 appVersion=%q 不一致；跑 node scripts/sync-version.mjs 同步", where, v, appVersion)
		}
	}
}

// TestInstallerAssetNameIsVersioned 钉死安装包资产名带版本号：旧版客户端的内置更新
// 按资产名缓存到 updates\<资产名>，文件名跨版本固定会让老客户端永远复用旧缓存。
// project.nsi 的 OutFile 与 build-installer.ps1 算出的产物路径必须同口径。
func TestInstallerAssetNameIsVersioned(t *testing.T) {
	nsi, err := os.ReadFile("build/windows/installer/project.nsi")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(nsi), "${INFO_PROJECTNAME}-${INFO_PRODUCTVERSION}-${ARCH}-installer.exe") {
		t.Error("project.nsi 的 OutFile 必须带 ${INFO_PRODUCTVERSION}（旧客户端按资产名缓存安装包）")
	}
	ps1, err := os.ReadFile("tools/build-installer.ps1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(ps1), "CaDt-DataLens-$productVersion-amd64-installer.exe") {
		t.Error("build-installer.ps1 的产物名必须与 project.nsi 的 OutFile 同口径（带版本号）")
	}
}

// ===== 启动设置与默认应用测试 =====
func TestConsumeStartupSettings(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	app := NewApp()
	winReg := app.winReg
	state := winReg.Add(windowSpec{Name: "test-startup-settings", Mode: windowModeMain, SettingsPane: "models"})
	defer winReg.Remove(state.Name())
	if got := app.ConsumeStartupSettings(context.Background()); got != "models" {
		t.Fatalf("first = %q", got)
	}
	if got := app.ConsumeStartupSettings(context.Background()); got != "" {
		t.Fatalf("second = %q", got)
	}
}

// OpenWithDefaultApp 的前置校验必须拦住空路径与不存在的路径：
// 这两种输入在到达 ShellExecute 之前就返回，测试不会真的拉起外部程序。
func TestOpenWithDefaultAppRejectsBadPaths(t *testing.T) {
	app := NewApp()
	if err := app.OpenWithDefaultApp("   "); err == nil {
		t.Fatalf("空路径应当报错")
	}
	missing := filepath.Join(t.TempDir(), "nope.txt")
	if err := app.OpenWithDefaultApp(missing); err == nil {
		t.Fatalf("不存在的路径应当报错")
	} else if !strings.Contains(err.Error(), "路径不存在") {
		t.Fatalf("错误文案应当说明路径不存在：%v", err)
	}
}

// 零值 App 同样要能拒绝无效路径：插件的资源管理器定位回调（host.go 的
// newPluginsBindings）用的就是 (&App{}).ShowInFolder。服务化嵌入时两个承载类型
// 必须按值嵌入，否则零值 App 上的提升方法会在 nil 指针上 panic。
func TestZeroValueAppRejectsBadShellPaths(t *testing.T) {
	app := &App{}
	missing := filepath.Join(t.TempDir(), "nope.txt")
	if err := app.ShowInFolder("   "); err == nil {
		t.Fatal("零值 App 的 ShowInFolder 应拒绝空白路径")
	}
	if err := app.ShowInFolder(missing); err == nil || !strings.Contains(err.Error(), "路径不存在") {
		t.Fatalf("零值 App 的 ShowInFolder 应拒绝不存在的路径：%v", err)
	}
	if err := app.OpenWithDefaultApp("   "); err == nil {
		t.Fatal("零值 App 的 OpenWithDefaultApp 应拒绝空白路径")
	}
	if err := app.OpenWithDefaultApp(missing); err == nil || !strings.Contains(err.Error(), "路径不存在") {
		t.Fatalf("零值 App 的 OpenWithDefaultApp 应拒绝不存在的路径：%v", err)
	}
}

func TestZeroValueAppReportsUninitializedScheduler(t *testing.T) {
	items, err := (&App{}).AIScheduleList()
	if items != nil || err == nil || err.Error() != "AI 定时任务调度器未初始化" {
		t.Fatalf("零值 App 的 AIScheduleList = (%v, %v)，期望返回未初始化错误", items, err)
	}
}

// 信箱监听注册失败时，失败重试不能反转已持久化的开关。
// 只用临时配置和永远拒绝的假监听器，不打开实际监听。
type failedBridgeWatcher struct{}

func (failedBridgeWatcher) Watch(_, _, _, _ string) error { return os.ErrPermission }
func (failedBridgeWatcher) Unwatch(_, _, _ string)        {}

func TestBridgeEnableFailurePreservesPreviousSetting(t *testing.T) {
	for _, prior := range []bool{false, true} {
		root := t.TempDir()
		settings := toolsettings.New(toolsettings.Deps{Root: func() string { return root }})
		if err := settings.BridgeSetEnabled(prior); err != nil {
			t.Fatal(err)
		}
		box := bridgembox.New(bridgembox.Config{Root: root, Watcher: failedBridgeWatcher{}, Settings: settings})
		app := &App{toolsettingsService: settings, bridgeBox: box}
		if err := app.BridgeSetEnabled(context.Background(), true); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("prior=%t: expected synthetic watcher rejection, got %v", prior, err)
		}
		if got, err := settings.BridgeEnabled(); err != nil || got != prior {
			t.Fatalf("prior=%t: persisted state after failure = %t, err=%v", prior, got, err)
		}
	}
}

// 走 NewApp 的真实嵌入服务，避免只验证方法集而漏掉未接线的 nil 接收者。
func TestPatchServiceWired(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	app := NewApp()
	if app.patchService == nil {
		t.Fatal("NewApp 未装配补丁服务")
	}
	got, err := app.PatchParseText("--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n")
	if err != nil {
		t.Fatal(err)
	}
	if got.Added != 1 || got.Removed != 1 || got.PlanID != "" {
		t.Fatalf("PatchParseText = %+v", got)
	}
}
