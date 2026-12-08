package fsops

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// SaveDataURL 需要为不存在的父目录自动建目录（Markdown 粘贴图片落盘到
// 文档子目录 / AppData 场景），并保证多级子目录一次到位。
func TestSaveDataURLCreatesParentDirs(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "assets", "img", "deep", "pic.png")
	dataURL := "data:image/png;base64," + "aGVsbG8="
	if err := new(FS).SaveDataURL(target, dataURL); err != nil {
		t.Fatalf("SaveDataURL: %v", err)
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("落盘文件不存在: %v", err)
	}
	if string(raw) != "hello" {
		t.Fatalf("内容不符: %q", string(raw))
	}
	// 无效 dataURL 与空路径仍按原口径报错
	if err := new(FS).SaveDataURL(target, "data:image/png;base64,!!!"); err == nil {
		t.Fatal("无效 base64 应报错")
	}
	if err := new(FS).SaveDataURL("", dataURL); err == nil {
		t.Fatal("空路径应报错")
	}
	if !strings.Contains(target, filepath.Join("assets", "img")) {
		t.Fatalf("目标路径异常: %q", target)
	}
}
