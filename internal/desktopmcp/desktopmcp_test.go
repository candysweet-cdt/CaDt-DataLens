package desktopmcp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"datalens/internal/mcp"
	"desktopprobe/engine"
)

// 清单顺序即设置页的渲染顺序，改动它要同时看设置页与工具分组的可读性。
var wantWorkerNames = []string{
	"Observe", "Act", "Verify", "Batch", "AppRead", "ListWindows",
	"Snapshot", "Screenshot", "DisplayInventory", "Click", "Type", "Scroll", "Move",
	"Shortcut", "Wait", "WaitFor", "Find", "Clipboard", "Scrape", "MultiSelect", "MultiEdit",
	"App", "ControlStatus",
}

func TestWorkerCatalog(t *testing.T) {
	plan := BuildPlan()
	if plan.ServerName != ServerName || ServerName != "windows" {
		t.Fatalf("serverName 不符：%q / %q", plan.ServerName, ServerName)
	}
	if runtime.GOOS != "windows" {
		if len(plan.WorkerTools) != 0 || len(DefaultWorkerNames()) != 0 {
			t.Fatal("不支持的平台不应显示入口")
		}
		return
	}
	if got := DefaultWorkerNames(); !slices.Equal(got, wantWorkerNames) {
		t.Fatalf("工具清单或顺序变了：\n got %v\nwant %v", got, wantWorkerNames)
	}
	// 快照可以随意改，不会写回清单。
	plan.WorkerTools[0].Name = "被调用方改写"
	if first := BuildPlan().WorkerTools[0].Name; first != wantWorkerNames[0] {
		t.Fatalf("BuildPlan 必须每次给副本，实际首项被改成了 %q", first)
	}
}

// 配置层清单必须与执行器实际暴露的工具一致：多一个，设置页会出现勾了也没用的开关；
// 少一个，工具永远勾不上。
func TestWorkerCatalogMatchesEngine(t *testing.T) {
	raw, err := engine.DesktopWorkerSchema()
	if err != nil {
		t.Fatal(err)
	}
	var defs []struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &defs); err != nil {
		t.Fatal(err)
	}
	got := make([]string, len(defs))
	for i := range defs {
		got[i] = defs[i].Name
	}
	slices.Sort(got)
	want := DefaultWorkerNames()
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("配置层清单与执行器注册的工具不一致：\n 执行器 %v\n配置层 %v", got, want)
	}
}

func TestWorkerConfigDropsUnknownTools(t *testing.T) {
	if runtime.GOOS != "windows" {
		if _, err := WorkerConfig(nil); err == nil {
			t.Fatal("不支持的平台应返回错误")
		}
		return
	}
	cfg, err := WorkerConfig([]string{"Observe", "PowerShell", "Act", "Act", "Bogus", "Snapshot"})
	if err != nil {
		t.Fatal(err)
	}
	// 清单外的名字（旧执行器留下的系统类工具、拼错的）一律丢弃，重复的只留一个。
	if !slices.Equal(cfg.EnabledTools, []string{"Observe", "Act", "Snapshot"}) {
		t.Fatalf("enabledTools = %v", cfg.EnabledTools)
	}
	if len(cfg.Args) != 1 || cfg.Args[0] != "--desktop-worker" || !filepath.IsAbs(cfg.Command) {
		t.Fatalf("命令应是宿主自身：%+v", cfg)
	}
	if cfg.Notes == "" {
		t.Fatal("notes 不能为空（模型唯一的使用约定来源）")
	}
}

func TestManagedDesktopPython(t *testing.T) {
	prev := testRootOverride
	testRootOverride = t.TempDir()
	t.Cleanup(func() { testRootOverride = prev })
	released := filepath.Join(rootDir(), "builtin-desktop-mcp", "0.8.9+p5", "windows_mcp-0.8.9+p5-py3-none-any.whl")
	cases := []struct {
		name    string
		command string
		args    []string
		want    bool
	}{
		{"内置 wheel 的释放路径", "uvx", []string{"--from", released, "windows-mcp", "serve", "--no-control"}, true},
		{"uvx.exe 同样算", "uvx.exe", []string{"--from", released, "windows-mcp"}, true},
		{"早期从 PyPI 现拉", "uvx", []string{"--from", "windows-mcp", "windows-mcp", "serve"}, true},
		{"早期带版本的 PyPI 包名", "uvx", []string{"--from", "windows-mcp==0.8.9", "windows-mcp", "serve"}, true},
		{"用户自备路径的 wheel 不算", "uvx", []string{"--from", filepath.Join(t.TempDir(), "windows_mcp-0.8.9-py3-none-any.whl"), "windows-mcp"}, false},
		{"兄弟目录不能被前缀匹配误命中", "uvx", []string{"--from", filepath.Join(rootDir(), "builtin-desktop-mcp-evil", "x.whl"), "windows-mcp"}, false},
		{"别的命令不算", "python", []string{"--from", released, "windows-mcp"}, false},
		{"不是 windows-mcp 的包不算", "uvx", []string{"--from", released, "other-mcp"}, false},
		{"参数不足", "uvx", []string{"--from"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ManagedDesktopPython(tc.command, tc.args); got != tc.want {
				t.Fatalf("ManagedDesktopPython = %v，want %v", got, tc.want)
			}
		})
	}
}

func TestImageToModel(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	worker := mcp.MCPServerConfig{Command: exe, Args: []string{"--desktop-worker"}}
	if !mcp.IsDesktopWorker(worker) {
		t.Skip("当前进程的可执行文件路径无法用于构造内置 Worker 行")
	}
	cases := []struct {
		name string
		cfg  mcp.MCPServerConfig
		tool string
		args string
		want bool
	}{
		{"内置 Screenshot 附图", worker, "Screenshot", `{}`, true},
		{"内置 Snapshot 附图", worker, "Snapshot", `{"window":"记事本"}`, true},
		{"带 save_path 是存文件，不附图", worker, "Screenshot", `{"save_path":"D:\\shots\\a.png"}`, false},
		{"save_path 空串等同没传", worker, "Snapshot", `{"save_path":""}`, true},
		{"save_path 只有空白等同没传", worker, "Snapshot", `{"save_path":"  "}`, true},
		{"动作后的视觉反馈附图", worker, "Click", `{"after":{"observe":"vision"}}`, true},
		{"动作后只要文本不附图", worker, "Batch", `{"after":"document"}`, false},
		{"Observe 显式要视觉兜底才附图", worker, "Observe", `{"intent":"adaptive","vision_if_empty":true}`, true},
		{"普通 Observe 不附图", worker, "Observe", `{}`, false},
		{"AppRead 不是看画面", worker, "AppRead", `{}`, false},
		{"用户自备的桌面服务不附图", mcp.MCPServerConfig{Command: "uvx", Args: []string{"--from", "windows-mcp", "windows-mcp"}}, "Screenshot", `{}`, false},
		{"冒充内置 Worker 的行不附图", mcp.MCPServerConfig{Command: exe + ".other", Args: []string{"--desktop-worker"}}, "Screenshot", `{}`, false},
		{"参数不是对象时按没传 save_path 处理", worker, "Screenshot", `[1,2]`, true},
		{"参数为空", worker, "Screenshot", ``, true},
	}
	for _, c := range cases {
		var args json.RawMessage
		if c.args != "" {
			args = json.RawMessage(c.args)
		}
		if got := ImageToModel(c.cfg, c.tool, args); got != c.want {
			t.Errorf("%s：ImageToModel = %v， want %v", c.name, got, c.want)
		}
	}
}
