package agentcli

// model_catalog_v2_test.go：模型目录 v2 缓存诊断只报可用性与版本，不输出原文 / 来源键 / 原 URL。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCatalogSourceIncludesV2WhenInjected(t *testing.T) {
	root := t.TempDir()
	src := ConfigSources{
		ModelCatalogPath:   func(root string) string { return filepath.Join(root, "model-catalog.json") },
		ModelCatalogV2Path: func(root string) string { return filepath.Join(root, "model-catalog.v2.json") },
	}
	sources := src.catalogSource(root)
	if len(sources) != 2 {
		t.Fatalf("应同时列 v1 与 v2 两个来源：%d", len(sources))
	}
	if sources[0].ID != "model_catalog" || sources[1].ID != "model_catalog_v2" {
		t.Fatalf("来源 id / 顺序不符：%s, %s", sources[0].ID, sources[1].ID)
	}
	if sources[1].Exists {
		t.Fatal("没有缓存时 v2 来源应标为不存在")
	}
	// 未注入 v2 路径（存量测试 / 宿主未接线）时保持原样只有一个来源
	plain := ConfigSources{ModelCatalogPath: src.ModelCatalogPath}.catalogSource(root)
	if len(plain) != 1 {
		t.Fatalf("未注入 v2 路径不应新增来源：%d", len(plain))
	}
}

func TestProbeCatalogV2SourceReportsRevisionOnly(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "model-catalog.v2.json")
	const secretText = `{"schemaVersion":2,"revision":7,"source":"s","profiles":{},"models":[{"id":"secret-model-id"}]}`
	envelope, err := json.Marshal(map[string]any{
		"sourceKey": strings.Repeat("a", 64),
		"revision":  7,
		"fetchedAt": int64(1_760_000_000),
		"text":      secretText,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, envelope, 0o600); err != nil {
		t.Fatal(err)
	}
	src := probeCatalogV2Source(path)
	if !src.Exists || !src.Readable || src.ParseError != "" {
		t.Fatalf("合法封装应可读：%+v", src)
	}
	if !strings.Contains(src.Notes, "revision 7") {
		t.Fatalf("Notes 应报版本：%q", src.Notes)
	}
	raw, err := json.Marshal(src)
	if err != nil {
		t.Fatal(err)
	}
	report := string(raw)
	for _, leaked := range []string{"secret-model-id", "schemaVersion", strings.Repeat("a", 64)} {
		if strings.Contains(report, leaked) {
			t.Fatalf("诊断不得输出原文 / 来源键：%s", report)
		}
	}

	cases := []struct {
		name     string
		path     string
		wantErr  bool
		wantNote string
	}{
		{name: "空路径", path: "", wantErr: true},
		{name: "不存在", path: filepath.Join(dir, "missing.json"), wantNote: "尚未同步"},
		{name: "目录", path: dir, wantErr: true},
	}
	for _, tc := range cases {
		got := probeCatalogV2Source(tc.path)
		if tc.wantErr && got.ParseError == "" {
			t.Fatalf("%s 应标 ParseError：%+v", tc.name, got)
		}
		if tc.wantNote != "" && !strings.Contains(got.Notes, tc.wantNote) {
			t.Fatalf("%s 的 Notes 不符：%q", tc.name, got.Notes)
		}
	}

	badPath := filepath.Join(dir, "bad.json")
	if err := os.WriteFile(badPath, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := probeCatalogV2Source(badPath); got.ParseError == "" {
		t.Fatalf("坏封装应标 ParseError：%+v", got)
	}
	noRev := filepath.Join(dir, "norev.json")
	if err := os.WriteFile(noRev, []byte(`{"sourceKey":"abc","fetchedAt":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := probeCatalogV2Source(noRev); got.ParseError == "" {
		t.Fatalf("缺字段封装应标 ParseError：%+v", got)
	}
}
