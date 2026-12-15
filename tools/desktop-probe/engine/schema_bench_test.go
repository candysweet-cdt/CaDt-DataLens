//go:build windows

// 仅导出公开工具定义供离线对照，不启动 Worker 或调用桌面。
package engine

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

// Worker schema 预算：24 KB 以内的紧凑文本，避免工具表膨胀挤占上下文。
// 2026-12-15 由 23500 调到 24000：Click 新增 window（窗口内相对坐标）参数、WaitFor 写明 30 秒上限
// 与 ui_stable 在 CEF/WebView 上的 600ms 降级口径，共 +312 字节。
func TestWorkerSchemaBudget(t *testing.T) {
	before, err := json.Marshal(probeTools)
	if err != nil {
		t.Fatal(err)
	}
	data, err := DesktopWorkerSchema()
	if err != nil || len(data) > 24000 {
		t.Fatalf("schema bytes=%d err=%v", len(data), err)
	}
	after, err := json.Marshal(probeTools)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("mutated probe catalog")
	}
	for _, tool := range workerTools() {
		if tool.Description == "" {
			t.Fatal(tool.Name)
		}
	}
}

func TestExportDesktopCatalog(t *testing.T) {
	if os.Getenv("CADT_SCHEMA_BENCH") != "1" {
		t.Skip("按需导出")
	}
	data, err := DesktopWorkerSchema()
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("CATALOG=%s", data)
}
