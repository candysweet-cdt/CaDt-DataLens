// mcpregistry 测试：用 httptest 假 registry 验证筛选与「包/远程」两种映射。
package mcpregistry

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func fakeRegistry(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v0.1/servers" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"servers": []map[string]any{
				{"name": "io.modelcontextprotocol/everything", "description": "全部能力演示", "status": "active", "version": "1.0.0",
					"packages": []map[string]any{{"registryType": "npm", "identifier": "@modelcontextprotocol/server-everything"}}},
				{"name": "com.example/remote", "description": "远程服务", "status": "active", "version": "2.0.0",
					"remotes": []map[string]any{{"type": "streamable-http", "url": "https://api.example.com/mcp"}}},
				{"name": "com.example/deleted", "description": "已下架", "status": "deleted", "version": "0.1.0",
					"packages": []map[string]any{{"registryType": "npm", "identifier": "gone"}}},
				{"name": "com.example/py", "description": "Python 包", "status": "active", "version": "1.2.3",
					"packages": []map[string]any{{"registryType": "pypi", "identifier": "weather-mcp"}}},
			},
		})
	}))
}

func TestSearchMapsPackagesAndRemotes(t *testing.T) {
	srv := fakeRegistry(t)
	defer srv.Close()
	got, err := Search(context.Background(), "anything", 20, Deps{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("搜索失败：%v", err)
	}
	// deleted 应被过滤，剩 3 条
	if len(got) != 3 {
		t.Fatalf("应过滤掉非 active 条目，实际 %d：%+v", len(got), got)
	}
	byName := map[string]Candidate{}
	for _, c := range got {
		byName[c.Name] = c
	}
	if c := byName["io.modelcontextprotocol/everything"]; c.Transport != "stdio" || c.Command != "npx" || len(c.Args) != 2 {
		t.Fatalf("npm 映射不符：%+v", c)
	}
	if c := byName["com.example/remote"]; c.Transport != "http" || c.URL != "https://api.example.com/mcp" {
		t.Fatalf("remote 映射不符：%+v", c)
	}
	if c := byName["com.example/py"]; c.Command != "uvx" {
		t.Fatalf("pypi 映射不符：%+v", c)
	}
	if _, ok := byName["com.example/deleted"]; ok {
		t.Fatal("deleted 条目不应出现")
	}
}

func TestSearchUnavailable(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	if _, err := Search(context.Background(), "x", 10, Deps{BaseURL: srv.URL}); err == nil {
		t.Fatal("5xx 应报错")
	}
}
