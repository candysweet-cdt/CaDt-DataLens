package httpclient

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"datalens/internal/dpapi"
)

// dpapiSupported：Windows 真 DPAPI；非 Windows 透传退路（密封标记 true 但值原样）。
func dpapiSupported() bool { return dpapi.Supported() }

// testAppRoot 是当前测试的应用数据根（由 withTempStore 设置）。
// 2026-12-01 起 Service 自带 Deps，不再有包级 AppDataDir 可改；测试通过 newSvc() 组装。
var testAppRoot string

// newSvc 返回指向当前测试根的 Service。
func newSvc() *Service {
	return New(Deps{AppDataDir: func() string { return testAppRoot }})
}

// withTempStore：把应用数据根指到临时目录，测试各自隔离（不污染真实应用数据）。
func withTempStore(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	testAppRoot = dir
	t.Cleanup(func() { testAppRoot = "" })
	return dir
}

func saveJSON(t *testing.T, svc *Service, kind string, item map[string]any) *response {
	t.Helper()
	payload, _ := json.Marshal(map[string]any{"kind": kind, "item": item})
	return parseOut(t, svc.SaveHttpCollection(string(payload)))
}

func mustSaveCollection(t *testing.T, svc *Service, id string) *response {
	t.Helper()
	return saveJSON(t, svc, "collection", map[string]any{
		"id": id, "name": "登录接口", "group": "认证",
		"method": "POST", "url": "https://api.example.com/login",
		"headers": []map[string]any{
			{"name": "Authorization", "value": "Bearer secret-token"},
			{"name": "Accept", "value": "application/json"},
		},
		"body": map[string]any{
			"kind": "raw",
			"text": `{"username":"u1","password":"p@ss"}`,
		},
		"timeoutMs": 30000, "followRedirects": true, "verifyTls": true, "ts": 12345,
	})
}

// TestCollectionSaveListRoundtrip：保存 → 文件里值是密文 → List 回读是明文。
func TestCollectionSaveListRoundtrip(t *testing.T) {
	dir := withTempStore(t)
	svc := newSvc()
	if out := mustSaveCollection(t, svc, ""); !out.OK {
		t.Fatalf("保存失败: %+v", out)
	}

	// 文件层：Windows 上值密封（明文不得出现、Sealed=true）；非 Windows 透传退路明文 + Sealed=false
	raw, err := os.ReadFile(filepath.Join(dir, storeFileName))
	if err != nil {
		t.Fatalf("读存储文件: %v", err)
	}
	content := string(raw)
	if dpapiSupported() {
		if strings.Contains(content, "secret-token") || strings.Contains(content, "p@ss") {
			t.Fatalf("明文值泄漏进存储文件：\n%s", content)
		}
		if !strings.Contains(content, `"sealed": true`) {
			t.Fatalf("未见密封标记：\n%s", content)
		}
	} else if !strings.Contains(content, `"sealed": false`) {
		t.Fatalf("非 Windows 应存明文 + Sealed=false（透传退路）：\n%s", content)
	}
	if !strings.Contains(content, `"name": "登录接口"`) || !strings.Contains(content, "api.example.com") {
		t.Fatalf("非敏感字段（名称 / URL）应保持明文可检视：\n%s", content)
	}
	if !strings.Contains(content, `"ts": 12345`) {
		t.Fatalf("自带上送 ts 应保留：\n%s", content)
	}

	// 回读层：值已解密
	var listed struct {
		OK          bool `json:"ok"`
		Collections []struct {
			ID      string `json:"id"`
			Name    string `json:"name"`
			Group   string `json:"group"`
			Headers []struct {
				Name  string `json:"name"`
				Value string `json:"value"`
			} `json:"headers"`
			Body struct {
				Kind string `json:"kind"`
				Text string `json:"text"`
			} `json:"body"`
		} `json:"collections"`
	}
	if err := json.Unmarshal([]byte(svc.ListHttpCollections()), &listed); err != nil {
		t.Fatalf("List 信封解析: %v", err)
	}
	if !listed.OK || len(listed.Collections) != 1 {
		t.Fatalf("清单不符: %+v", listed)
	}
	c := listed.Collections[0]
	if c.Name != "登录接口" || c.Group != "认证" {
		t.Fatalf("明文字段不符: %+v", c)
	}
	if len(c.Headers) != 2 || c.Headers[0].Value != "Bearer secret-token" || c.Headers[1].Value != "application/json" {
		t.Fatalf("头值回读不符: %+v", c.Headers)
	}
	if c.Body.Text != `{"username":"u1","password":"p@ss"}` {
		t.Fatalf("body 文本回读不符: %q", c.Body.Text)
	}
}

// TestCollectionUpsertById：同 id 原位覆盖，不新增。
func TestCollectionUpsertById(t *testing.T) {
	withTempStore(t)
	svc := newSvc()
	mustSaveCollection(t, svc, "col-x")
	if out := mustSaveCollection(t, svc, "col-x"); !out.OK {
		t.Fatalf("覆盖保存失败: %+v", out)
	}
	var listed struct {
		Collections []json.RawMessage `json:"collections"`
	}
	_ = json.Unmarshal([]byte(svc.ListHttpCollections()), &listed)
	if len(listed.Collections) != 1 {
		t.Fatalf("同 id 应原位覆盖，实际 %d 条", len(listed.Collections))
	}
}

// TestCollectionAutoID：空 id 自动生成 col- 前缀。
func TestCollectionAutoID(t *testing.T) {
	withTempStore(t)
	svc := newSvc()
	mustSaveCollection(t, svc, "")
	var listed struct {
		Collections []struct {
			ID string `json:"id"`
		} `json:"collections"`
	}
	_ = json.Unmarshal([]byte(svc.ListHttpCollections()), &listed)
	if len(listed.Collections) != 1 || !strings.HasPrefix(listed.Collections[0].ID, "col-") {
		t.Fatalf("空 id 应自动生成 col- 前缀: %+v", listed)
	}
}

// TestEnvironmentSaveAndDecrypt：环境变量值密封落盘、回读明文。
func TestEnvironmentSaveAndDecrypt(t *testing.T) {
	dir := withTempStore(t)
	svc := newSvc()
	if out := saveJSON(t, svc, "environment", map[string]any{
		"id": "", "name": "测试环境",
		"vars": []map[string]any{
			{"key": "baseUrl", "value": "https://test.example.com"},
			{"key": "apiKey", "value": "sk-live-secret"},
		},
	}); !out.OK {
		t.Fatalf("环境保存失败: %+v", out)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, storeFileName))
	if dpapiSupported() && strings.Contains(string(raw), "sk-live-secret") {
		t.Fatalf("环境变量明文泄漏进存储文件")
	}
	var listed struct {
		Environments []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
			Vars []struct {
				Key   string `json:"key"`
				Value string `json:"value"`
			} `json:"vars"`
		} `json:"environments"`
	}
	if err := json.Unmarshal([]byte(svc.ListHttpCollections()), &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Environments) != 1 || listed.Environments[0].Name != "测试环境" {
		t.Fatalf("环境清单不符: %+v", listed)
	}
	vars := listed.Environments[0].Vars
	if len(vars) != 2 || vars[0].Value != "https://test.example.com" || vars[1].Value != "sk-live-secret" {
		t.Fatalf("环境变量回读不符: %+v", vars)
	}
}

// TestDecryptFailurePlaceholder：密文损坏 → 占位值 + 原密文保留（不覆盖，原用户还能修）。
func TestDecryptFailurePlaceholder(t *testing.T) {
	dir := withTempStore(t)
	svc := newSvc()
	mustSaveCollection(t, svc, "col-bad")
	// 手工破坏第一条密封值（模拟换用户 / 换机器：密文解不开——密文是 base64，文件里无明文可替换）
	path := filepath.Join(dir, storeFileName)
	raw, _ := os.ReadFile(path)
	var data storeData
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	data.Collections[0].Headers[0].Value.Value = "corrupted-not-a-dpapi-blob"
	data.Collections[0].Headers[0].Value.Sealed = true
	corrupted, err := json.Marshal(&data)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, corrupted, 0o600); err != nil {
		t.Fatal(err)
	}
	var listed struct {
		Collections []struct {
			Headers []struct {
				Name  string `json:"name"`
				Value string `json:"value"`
			} `json:"headers"`
		} `json:"collections"`
	}
	if err := json.Unmarshal([]byte(svc.ListHttpCollections()), &listed); err != nil {
		t.Fatal(err)
	}
	// Windows 上 DPAPI 解密失败 → 占位；非 Windows 透传退路下值原样（两种都合法，按平台断言）
	if dpapiSupported() {
		if listed.Collections[0].Headers[0].Value != DecryptFailedPlaceholder {
			t.Fatalf("解密失败应给占位值: %+v", listed.Collections[0].Headers)
		}
		if !strings.Contains(string(corrupted), "corrupted-not-a-dpapi-blob") {
			t.Fatalf("原密文应保留在文件里（不被覆盖）")
		}
	}
}

// TestSaveValidation：名称 / URL 必填、未知 kind 拒绝。
func TestSaveValidation(t *testing.T) {
	withTempStore(t)
	svc := newSvc()
	out := saveJSON(t, svc, "collection", map[string]any{
		"name": "  ", "method": "GET", "url": "https://x/",
	})
	if out.OK || !strings.Contains(out.Err, "名称") {
		t.Fatalf("空名称应报错: %+v", out)
	}
	out = saveJSON(t, svc, "collection", map[string]any{
		"name": "n", "method": "GET", "url": "",
	})
	if out.OK || !strings.Contains(out.Err, "URL") {
		t.Fatalf("空 URL 应报错: %+v", out)
	}
	out = saveJSON(t, svc, "weird", map[string]any{"id": "x"})
	if out.OK || !strings.Contains(out.Err, "未知的保存类型") {
		t.Fatalf("未知 kind 应报错: %+v", out)
	}
	out = saveJSON(t, svc, "environment", map[string]any{"name": "", "vars": []any{}})
	if out.OK || !strings.Contains(out.Err, "环境名称") {
		t.Fatalf("空环境名应报错: %+v", out)
	}
}

// TestDeleteCollectionAndEnvironment：按 id 删除两类条目；未知 id 返回 false。
func TestDeleteCollectionAndEnvironment(t *testing.T) {
	withTempStore(t)
	svc := newSvc()
	mustSaveCollection(t, svc, "col-del")
	saveJSON(t, svc, "environment", map[string]any{
		"id": "env-del", "name": "e", "vars": []any{},
	})
	delOut := parseOut(t, svc.DeleteHttpCollection("col-del"))
	if !delOut.OK {
		t.Fatalf("删除收藏失败: %+v", delOut)
	}
	delOut = parseOut(t, svc.DeleteHttpCollection("env-del"))
	if !delOut.OK {
		t.Fatalf("删除环境失败: %+v", delOut)
	}
	missingOut := parseOut(t, svc.DeleteHttpCollection("no-such"))
	if missingOut.OK || !strings.Contains(missingOut.Err, "未找到") {
		t.Fatalf("未知 id 应报「未找到」: %+v", missingOut)
	}
	var listed struct {
		Collections  []json.RawMessage `json:"collections"`
		Environments []json.RawMessage `json:"environments"`
	}
	_ = json.Unmarshal([]byte(svc.ListHttpCollections()), &listed)
	if len(listed.Collections) != 0 || len(listed.Environments) != 0 {
		t.Fatalf("删除后应为空: %+v", listed)
	}
	emptyOut := parseOut(t, svc.DeleteHttpCollection(""))
	if emptyOut.OK || !strings.Contains(emptyOut.Err, "为空") {
		t.Fatalf("空 id 应报错: %+v", emptyOut)
	}
}

// TestStoreEnvVarEmptyKeySkipped：空 key 的环境变量被丢弃。
func TestStoreEnvVarEmptyKeySkipped(t *testing.T) {
	withTempStore(t)
	svc := newSvc()
	saveJSON(t, svc, "environment", map[string]any{
		"id": "env-1", "name": "e",
		"vars": []map[string]any{
			{"key": "  ", "value": "dropped"},
			{"key": "k", "value": "kept"},
		},
	})
	var listed struct {
		Environments []struct {
			Vars []struct {
				Key string `json:"key"`
			} `json:"vars"`
		} `json:"environments"`
	}
	_ = json.Unmarshal([]byte(svc.ListHttpCollections()), &listed)
	if len(listed.Environments[0].Vars) != 1 || listed.Environments[0].Vars[0].Key != "k" {
		t.Fatalf("空 key 变量应被丢弃: %+v", listed)
	}
}
