package cognition

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCognitionVolumeUsesExternalDataContainer(t *testing.T) {
	project := t.TempDir()
	container := filepath.Join(t.TempDir(), "workspaces", "ws-1")
	s := New(Deps{DataContainer: func(string) (string, error) { return container, nil }})
	if err := os.WriteFile(filepath.Join(project, "main.go"), []byte("package main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Edit(project, editReq("add", []EntryIn{{Path: "main.go", F: "组合根"}}, testMeta, "")); err != nil {
		t.Fatalf("认知卷写入失败：%v", err)
	}
	meta := filepath.Join(container, ".cadt", "cognition", MetaName)
	if _, err := os.Stat(meta); err != nil {
		t.Fatalf("认知卷未落到数据容器：%v", err)
	}
	if _, err := os.Stat(filepath.Join(project, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("外置模式不得在主目录创建 .cadt：%v", err)
	}
}
