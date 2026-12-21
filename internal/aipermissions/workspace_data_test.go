package aipermissions

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRulesWriteUsesExternalDataContainer(t *testing.T) {
	project := t.TempDir()
	container := filepath.Join(t.TempDir(), "workspaces", "ws-1")
	svc := New(Deps{DataContainer: func(string) (string, error) { return container, nil }})
	path, err := svc.AIProjectRulesWrite(project, `{"rules":[]}`)
	if err != nil {
		t.Fatalf("写规则失败：%v", err)
	}
	want := filepath.Join(container, ".cadt", FileName)
	if filepath.Clean(path) != want {
		t.Fatalf("规则落点 = %q，want %q", path, want)
	}
	if _, err := os.Stat(want); err != nil {
		t.Fatalf("规则文件未落盘：%v", err)
	}
	if _, err := os.Stat(filepath.Join(project, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("外置模式不得在主目录创建 .cadt：%v", err)
	}
}
