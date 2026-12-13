package presetcatalog

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const validCatalog = `{
  "version": "2026.12.13",
  "presets": [{"id": "demo", "name": "Demo", "baseUrl": "https://example.com/v1/tools",
    "auth": {"type": "bearer", "env": "BRIDGE_API_KEY"},
    "tools": {"search": {"path": "/search", "request": "json", "body": {"q": "{{query}}"}, "result": {"text": "results"}}}}]
}`

func newService(t *testing.T) (*Service, string) {
	t.Helper()
	dir := t.TempDir()
	return New(Deps{AppDataDir: func() string { return dir }, Version: "test"}), dir
}

// 同步成功：校验通过才落盘，cached 能读回并带出落盘时间。
func TestSyncWritesCacheAndCachedReadsBack(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(validCatalog))
	}))
	defer srv.Close()
	svc, dir := newService(t)

	blob, err := svc.ToolsPresetCatalogSync(srv.URL)
	if err != nil {
		t.Fatalf("同步应成功：%v", err)
	}
	if blob.Text != validCatalog {
		t.Fatalf("落盘内容应与响应一致")
	}
	if _, err := os.Stat(filepath.Join(dir, "preset-catalog.json")); err != nil {
		t.Fatalf("缓存文件应存在：%v", err)
	}
	cached, err := svc.ToolsPresetCatalogCached()
	if err != nil {
		t.Fatalf("读缓存失败：%v", err)
	}
	if cached.Text != validCatalog || cached.FetchedAt == 0 {
		t.Fatalf("缓存内容或时间戳不对：%+v", cached)
	}
}

// 远端返回 HTML 错误页：整份拒绝，旧缓存保持不动（不能半份生效）。
func TestSyncRejectsGarbageAndKeepsOldCache(t *testing.T) {
	svc, dir := newService(t)
	path := filepath.Join(dir, "preset-catalog.json")
	if err := os.WriteFile(path, []byte(validCatalog), 0o600); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("<html><body>404 Not Found</body></html>"))
	}))
	defer srv.Close()

	if _, err := svc.ToolsPresetCatalogSync(srv.URL); err == nil {
		t.Fatal("非 JSON 响应必须报错")
	}
	raw, err := os.ReadFile(path)
	if err != nil || string(raw) != validCatalog {
		t.Fatalf("同步失败时旧缓存必须原样保留，实际：%v %q", err, string(raw))
	}
}

// 非 http(s) 地址与空目录、缺 id 的表同样拒绝。
func TestFetchRejectsNonHTTPAndEmptyPresets(t *testing.T) {
	if _, err := fetch(context.Background(), "file:///etc/passwd", "test"); err == nil {
		t.Fatal("file:// 必须拒绝")
	}
	if _, err := fetch(context.Background(), "", "test"); err == nil {
		t.Fatal("空地址必须拒绝")
	}
	svc, _ := newService(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"version":"1","presets":[]}`))
	}))
	defer srv.Close()
	if _, err := svc.ToolsPresetCatalogSync(srv.URL); err == nil || !strings.Contains(err.Error(), "presets") {
		t.Fatalf("空 presets 应报缺少数组，实际：%v", err)
	}
}

// Reset 删缓存回到内置目录。
func TestResetRemovesCache(t *testing.T) {
	svc, dir := newService(t)
	path := filepath.Join(dir, "preset-catalog.json")
	if err := os.WriteFile(path, []byte(validCatalog), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := svc.ToolsPresetCatalogReset(); err != nil {
		t.Fatalf("Reset 失败：%v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("缓存文件应已删除")
	}
	blob, err := svc.ToolsPresetCatalogCached()
	if err != nil {
		t.Fatalf("无缓存不算错误：%v", err)
	}
	if blob.Text != "" || blob.FetchedAt != 0 {
		t.Fatalf("无缓存时应返回空 blob，实际：%+v", blob)
	}
}
