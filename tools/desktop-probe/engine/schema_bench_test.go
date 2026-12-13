//go:build windows

// 仅导出公开工具定义供离线对照，不启动 Worker 或调用桌面。
package engine

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

func TestWorkerSchemaBudget(t *testing.T) {
	before, err := json.Marshal(probeTools)
	if err != nil {
		t.Fatal(err)
	}
	data, err := DesktopWorkerSchema()
	if err != nil || len(data) > 23500 {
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
