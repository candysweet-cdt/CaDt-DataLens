// 桌面 Worker 的配置只继承明确勾选的工具，截图仅信任本进程的可执行文件。
package desktopmcp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
)

func TestRemoveDesktopPython(t *testing.T) {
	old := testRootOverride
	testRootOverride = t.TempDir()
	defer func() { testRootOverride = old }()
	if err := os.MkdirAll(WheelDir(), 0755); err != nil {
		t.Fatal(err)
	}
	keep := filepath.Join(WheelDir(), "user.txt")
	for _, file := range []string{WheelPath(), keep} {
		if e := os.WriteFile(file, []byte("test"), 0600); e != nil {
			t.Fatal(e)
		}
	}
	if !ManagedDesktopPython("uvx", ServerConfig(WheelPath()).Args) || ManagedDesktopPython("custom", ServerConfig(WheelPath()).Args) {
		t.Fatal("ownership")
	}
	if RemoveDesktopPython(func() error { return os.ErrPermission }) == nil {
		t.Fatal("ignored failure")
	}
	if _, err := os.Stat(WheelPath()); err != nil {
		t.Fatal(err)
	}
	if e := RemoveDesktopPython(func() error { return nil }); e != nil {
		t.Fatal(e)
	}
	if _, err := os.Stat(WheelPath()); !os.IsNotExist(err) {
		t.Fatal("wheel remains")
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatal(err)
	}
}

func TestWorkerConfigAndImages(t *testing.T) {
	if runtime.GOOS != "windows" {
		if len(BuildPlan().WorkerTools) != 0 {
			t.Fatal("不支持的平台不应显示入口")
		}
		return
	}
	if len(BuildPlan().WorkerTools) != 23 {
		t.Fatal("工具数量与 Worker 不符")
	}
	cfg, err := WorkerConfig([]string{"Observe", "PowerShell", "Act", "Act", "Bogus", "Snapshot"})
	if err != nil || !slices.Equal(cfg.EnabledTools, []string{"Observe", "Act", "Snapshot"}) {
		t.Fatal(cfg, err)
	}
	for _, tc := range []struct {
		name, args string
		want       bool
	}{
		{"Click", `{"after":{"observe":"vision"}}`, true}, {"Batch", `{"after":"document"}`, false}, {"Click", `{"after":"vision","save_path":"x"}`, false},
		{"Observe", `{"intent":"adaptive","vision_if_empty":true}`, true}, {"Observe", "{}", false}, {"Snapshot", "{}", true}, {"Screenshot", `{"save_path":"a"}`, false}, {"AppRead", "{}", false},
	} {
		if ImageToModel(cfg, tc.name, json.RawMessage(tc.args)) != tc.want {
			t.Fatal(tc)
		}
	}
	cfg.Command += ".other"
	if ImageToModel(cfg, "Screenshot", nil) {
		t.Fatal("冒充内置 Worker")
	}
}
