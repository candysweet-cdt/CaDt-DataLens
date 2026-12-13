package mcpbridge

import (
	"strings"
	"testing"
)

func catalogJSON(entries string) string {
	return `{"version":"2026.12.13","presets":[` + entries + `]}`
}

const goodEntry = `{"id":"demo","name":"Demo","group":"常用平台","baseUrl":"https://example.com/v1/tools",
  "auth":{"type":"bearer","env":"BRIDGE_API_KEY"},
  "tools":{"search":{"path":"/search","request":"json","body":{"q":"{{query}}"},"result":{"text":"results"}}}}`

// 单条校验不过只跳过该条（坏条目不该牵连其余平台）。
func TestParseCatalogSkipsBadEntries(t *testing.T) {
	badEntry := `{"id":"broken","name":"Broken","baseUrl":"ftp://example.com","tools":{"search":{"path":"/s"}}}`
	noID := `{"name":"NoId","baseUrl":"https://example.com","tools":{"search":{"path":"/s"}}}`
	catalog, err := ParseCatalog(catalogJSON(goodEntry + "," + badEntry + "," + noID))
	if err != nil {
		t.Fatalf("解析应成功：%v", err)
	}
	if len(catalog.Entries) != 1 || catalog.Entries[0].ID != "demo" {
		t.Fatalf("只应保留 demo，实际：%+v", catalog.DTOs())
	}
}

// 全部不合格 / 不是 JSON / 空数组都要报错（调用方据此判定"整份丢弃"）。
func TestParseCatalogRejectsWholeTable(t *testing.T) {
	cases := map[string]string{
		"非 JSON":  `not json`,
		"空数组":    `{"presets":[]}`,
		"全部不合格": `{"presets":[{"id":"x","baseUrl":"ftp://a","tools":{"s":{"path":"/s"}}}]}`,
	}
	for name, text := range cases {
		if _, err := ParseCatalog(text); err == nil {
			t.Fatalf("%s 应报错", name)
		}
	}
}

// 合并：远端同 id 覆盖内置、多出的追加；内置 hidden 不可被远端取消。
func TestMergeCatalogsOverrideAndHiddenSticky(t *testing.T) {
	base, err := ParseCatalog(catalogJSON(goodEntry + `,{"id":"secret","name":"自建网关","hidden":true,"baseUrl":"https://example.com/v1/tools",
		"tools":{"asr":{"path":"/asr","request":"multipart","fileField":"file","fileParam":"path","result":{"text":"text"}}}}`))
	if err != nil {
		t.Fatalf("内置目录解析失败：%v", err)
	}
	remote, err := ParseCatalog(catalogJSON(`{"id":"demo","name":"Demo 远端","baseUrl":"https://example.com/v2/tools",
		"tools":{"search":{"path":"/search","request":"json","body":{"q":"{{query}}"},"result":{"text":"results"}}}}` + `,{"id":"extra","name":"Extra","baseUrl":"https://example.com/v1/tools",
		"tools":{"fetch":{"path":"/fetch","request":"json","body":{"u":"{{url}}"},"result":{"text":"content"}}}}`))
	if err != nil {
		t.Fatalf("远端目录解析失败：%v", err)
	}
	merged := MergeCatalogs(base, remote)
	if len(merged.Entries) != 3 {
		t.Fatalf("应为 3 条（2 内置 + 1 新增），实际 %d", len(merged.Entries))
	}
	demo, _, ok := merged.ByID("demo")
	if !ok || demo.Name != "Demo 远端" {
		t.Fatalf("远端同 id 应覆盖内置名称，实际 %q", demo.Name)
	}
	for _, preset := range merged.DTOs() {
		if preset.ID == "secret" && !preset.Hidden {
			t.Fatal("内置 hidden 不能被远端取消")
		}
	}
	if merged.Source != "同步" || merged.Version != remote.Version {
		t.Fatalf("合并后应标记为同步来源与新版本：%+v", merged)
	}
}

// 内置目录本身必须能解析，且自建网关保持 hidden（回归：曾漏掉 name 覆盖与 hidden 透传）。
func TestBuiltinCatalogIsValid(t *testing.T) {
	catalog := Builtin()
	if len(catalog.Entries) == 0 {
		t.Fatal("内置目录解析失败（presets/catalog.json 校验不过）")
	}
	for _, preset := range catalog.DTOs() {
		if preset.ID == "candysweet-gateway" && !preset.Hidden {
			t.Fatal("自建网关必须 hidden（不进前端下拉）")
		}
		if preset.ID == "deepseek" && !strings.EqualFold(preset.Name, "DeepSeek") {
			t.Fatalf("DeepSeek 展示名不对：%q", preset.Name)
		}
	}
}
