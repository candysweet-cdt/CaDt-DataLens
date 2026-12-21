package aiworklog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorklogUsesExternalDataContainer(t *testing.T) {
	project := t.TempDir()
	container := filepath.Join(t.TempDir(), "workspaces", "ws-1")
	svc := New(Deps{DataContainer: func(workspace string) (string, error) {
		if filepath.Clean(workspace) != filepath.Clean(project) {
			t.Fatalf("意外工作区参数：%q", workspace)
		}
		return container, nil
	}})
	path, err := svc.AIWorklogAppend(project, "隔离验证", "摘要")
	if err != nil {
		t.Fatalf("写日志失败：%v", err)
	}
	if !strings.HasPrefix(filepath.Clean(path), filepath.Join(container, ".cadt", "logs")) {
		t.Fatalf("日志应落到数据容器：%q", path)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("日志文件未落盘：%v", err)
	}
	if _, err := os.Stat(filepath.Join(project, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("外置模式不得在主目录创建 .cadt：%v", err)
	}
}
