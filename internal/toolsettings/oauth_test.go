// oauth_test.go：ToolsConfigOAuthBegin/Finish/Refresh 的端到端（httptest 假授权服务器 + 环回回调）。
// 验证：发现 → 注册 → 授权 → 回调 → 换令牌 → 密文落库 → 来源 auth 变 oauth；
// 以及 refresh_token / client_id / 到期时间的持久化、ToolsConfigOAuthRefresh 续期、
// ResolveToken 的过期自动刷新、CIMD 优先（免注册）与 DCR 回退。
package toolsettings

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"datalens/internal/toolconfig"
)

// testUnseal 与 newService 的 Seal（"sealed:<desc>:<plain>"）配套：取最后一段为明文。
func testUnseal(stored, _ string) (string, error) {
	body := strings.TrimPrefix(stored, "sealed:")
	if i := strings.LastIndex(body, ":"); i >= 0 {
		return body[i+1:], nil
	}
	return body, nil
}

// fakeAS 假授权服务器。refreshToken 为真时令牌响应带 refresh_token 且支持
// refresh_token grant；cimd 为真时元数据声明支持 CIMD（/register 仍可访问供回退对比）。
type fakeAS struct {
	server       *httptest.Server
	registerHits int
	refreshHits  int
}

func newFakeAS(t *testing.T, refreshToken, cimd bool) *fakeAS {
	t.Helper()
	f := &fakeAS{}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, r *http.Request) {
		base := "http://" + r.Host
		meta := map[string]any{
			"issuer": base, "authorization_endpoint": base + "/authorize",
			"token_endpoint": base + "/token", "registration_endpoint": base + "/register",
			"code_challenge_methods_supported": []string{"S256"},
		}
		if cimd {
			meta["client_id_metadata_document_supported"] = true
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(meta)
	})
	mux.HandleFunc("/register", func(w http.ResponseWriter, r *http.Request) {
		f.registerHits++
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"client_id":"cid-1"}`))
	})
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		http.Redirect(w, r, q.Get("redirect_uri")+"?code=good-code&state="+url.QueryEscape(q.Get("state")), http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		switch r.Form.Get("grant_type") {
		case "authorization_code":
			if r.Form.Get("code") != "good-code" {
				http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
				return
			}
			body := map[string]any{"access_token": "oauth-access", "token_type": "Bearer", "expires_in": 3600}
			if refreshToken {
				body["refresh_token"] = "oauth-refresh"
			}
			_ = json.NewEncoder(w).Encode(body)
		case "refresh_token":
			f.refreshHits++
			if r.Form.Get("refresh_token") != "oauth-refresh" || r.Form.Get("client_id") == "" {
				http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "oauth-access-2", "token_type": "Bearer",
				"expires_in": 7200, "refresh_token": "oauth-refresh-2",
			})
		default:
			http.Error(w, `{"error":"unsupported_grant_type"}`, http.StatusBadRequest)
		}
	})
	f.server = httptest.NewServer(mux)
	t.Cleanup(f.server.Close)
	return f
}

// runOAuthFlow 走完 Begin → 模拟浏览器 → Finish，返回 Finish 结果。
func runOAuthFlow(t *testing.T, s *Service, sourceID string) map[string]interface{} {
	t.Helper()
	begin, err := s.ToolsConfigOAuthBegin(sourceID)
	if err != nil {
		t.Fatalf("发起授权失败：%v", err)
	}
	authURL, _ := begin["authUrl"].(string)
	flowID, _ := begin["flowId"].(string)
	if authURL == "" || flowID == "" {
		t.Fatalf("Begin 返回不完整：%+v", begin)
	}
	// 模拟浏览器：打授权 URL，跟随 302 到环回回调（state 由 AS 回带）。
	go func() {
		client := &http.Client{}
		res, err := client.Get(authURL)
		if err == nil && res != nil {
			res.Body.Close()
		}
	}()
	result, err := s.ToolsConfigOAuthFinish(sourceID, flowID)
	if err != nil {
		t.Fatalf("完成授权失败：%v", err)
	}
	return result
}

func newOAuthService(t *testing.T, root string) *Service {
	t.Helper()
	s := newService(t, root)
	s.deps.Unseal = testUnseal
	return s
}

func TestOAuthBeginFinish(t *testing.T) {
	srv := newFakeAS(t, false, false)
	root := t.TempDir()
	s := newOAuthService(t, root)
	patch := `{"sources":{"remote":{"transport":"http","url":"` + srv.server.URL + `/mcp","enabledTools":[]}}}`
	if _, err := s.ToolsConfigPatchV2(patch); err != nil {
		t.Fatal(err)
	}

	result := runOAuthFlow(t, s, "remote")
	if result["hasRefresh"] != false {
		t.Fatalf("无 refresh_token 的 AS 不应报 hasRefresh：%+v", result)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	src := cfg.Sources["remote"]
	if src.Auth == nil || src.Auth.Kind != toolconfig.AuthOAuth || src.Auth.TokenRef != toolconfig.KeyRef("source-remote") {
		t.Fatalf("来源 auth 应变为 oauth：%+v", src.Auth)
	}
	if src.Auth.ClientID != "cid-1" {
		t.Fatalf("DCR 的 client_id 应持久化（刷新要用）：%q", src.Auth.ClientID)
	}
	if src.Auth.ExpiresAt <= time.Now().Unix() {
		t.Fatalf("expiresAt 应为未来时间：%d", src.Auth.ExpiresAt)
	}
	rawConfig, _ := os.ReadFile(filepath.Join(root, "tools.json"))
	if strings.Contains(string(rawConfig), "oauth-access") {
		t.Fatal("tools.json 不允许出现明文令牌")
	}
}

// refresh_token / client_id / 到期时间持久化 + ToolsConfigOAuthRefresh 静默续期。
func TestOAuthRefreshPersistsAndRotates(t *testing.T) {
	srv := newFakeAS(t, true, false)
	root := t.TempDir()
	s := newOAuthService(t, root)
	patch := `{"sources":{"remote":{"transport":"http","url":"` + srv.server.URL + `/mcp","enabledTools":[]}}}`
	if _, err := s.ToolsConfigPatchV2(patch); err != nil {
		t.Fatal(err)
	}
	result := runOAuthFlow(t, s, "remote")
	if result["hasRefresh"] != true {
		t.Fatalf("AS 发了 refresh_token，应报 hasRefresh：%+v", result)
	}

	// refresh_token 密文在 tool-keys.json，配置里不落明文
	rawKeys, err := os.ReadFile(filepath.Join(root, "tool-keys.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawKeys), "source-remote-refresh") {
		t.Fatal("tool-keys.json 应有 refresh 条目")
	}
	rawConfig, _ := os.ReadFile(filepath.Join(root, "tools.json"))
	if strings.Contains(string(rawConfig), "oauth-refresh") {
		t.Fatal("tools.json 不允许出现明文 refresh_token")
	}

	// 静默续期：新 access_token 与新到期时间落库
	refreshed, err := s.ToolsConfigOAuthRefresh("remote")
	if err != nil {
		t.Fatalf("刷新失败：%v", err)
	}
	if refreshed["expiresAt"].(int64) <= time.Now().Unix() {
		t.Fatalf("刷新后的到期时间应是未来：%+v", refreshed)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Sources["remote"].Auth.ExpiresAt != refreshed["expiresAt"].(int64) {
		t.Fatal("配置里的 expiresAt 应同步更新")
	}
	if srv.refreshHits != 1 {
		t.Fatalf("刷新应恰好调一次令牌端点：%d", srv.refreshHits)
	}
}

// ResolveToken 的过期自动刷新：access_token 过期后，MCP 传输按 tokenRef 取令牌时
// 触发静默续期并返回新令牌。
func TestResolveTokenAutoRefreshOnExpiry(t *testing.T) {
	srv := newFakeAS(t, true, false)
	root := t.TempDir()
	s := newOAuthService(t, root)
	patch := `{"sources":{"remote":{"transport":"http","url":"` + srv.server.URL + `/mcp","enabledTools":[]}}}`
	if _, err := s.ToolsConfigPatchV2(patch); err != nil {
		t.Fatal(err)
	}
	runOAuthFlow(t, s, "remote")

	// 把到期时间改成过去：模拟令牌已过期
	rootPath := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(rootPath)
	if err != nil {
		t.Fatal(err)
	}
	src := cfg.Sources["remote"]
	src.Auth.ExpiresAt = time.Now().Add(-time.Hour).Unix()
	cfg.Sources["remote"] = src
	if err := toolconfig.Write(rootPath, cfg); err != nil {
		t.Fatal(err)
	}

	reader := RuntimeReader(s)
	got := reader.ResolveToken("dpapi:source-remote")
	if got != "oauth-access-2" {
		t.Fatalf("过期后应自动刷新并返回新令牌，实际 %q", got)
	}
	if srv.refreshHits != 1 {
		t.Fatalf("自动刷新应恰好一次：%d", srv.refreshHits)
	}
	// 未过期的令牌：直接返回，不打刷新
	got = reader.ResolveToken("dpapi:source-remote")
	if got != "oauth-access-2" || srv.refreshHits != 1 {
		t.Fatalf("未过期不应再次刷新：%q hits=%d", got, srv.refreshHits)
	}
}

// CIMD 优先：AS 声明支持 CIMD 且来源配置了元数据文档 URL → 不调注册端点，
// client_id = 元数据文档 URL。
func TestOAuthCIMDPreferred(t *testing.T) {
	srv := newFakeAS(t, false, true)
	root := t.TempDir()
	s := newOAuthService(t, root)
	metaURL := srv.server.URL + "/client-metadata.json"
	patch := fmt.Sprintf(`{"sources":{"remote":{"transport":"http","url":"%s/mcp","enabledTools":[],"auth":{"kind":"oauth","clientMetadataUrl":"%s"}}}}`,
		srv.server.URL, metaURL)
	if _, err := s.ToolsConfigPatchV2(patch); err != nil {
		t.Fatalf("带 CIMD 配置的补丁应通过：%v", err)
	}
	result := runOAuthFlow(t, s, "remote")
	if result["authMode"] != "cimd" {
		t.Fatalf("应走 CIMD：%+v", result)
	}
	if srv.registerHits != 0 {
		t.Fatalf("CIMD 下不应调动态注册：%d 次", srv.registerHits)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Sources["remote"].Auth.ClientID != metaURL {
		t.Fatalf("client_id 应是元数据文档 URL：%q", cfg.Sources["remote"].Auth.ClientID)
	}
}

// CIMD 未配置元数据 URL：回退 DCR（兼容老授权服务器）。
func TestOAuthDCRFallbackWhenNoCIMDMetadata(t *testing.T) {
	srv := newFakeAS(t, false, true)
	root := t.TempDir()
	s := newOAuthService(t, root)
	patch := `{"sources":{"remote":{"transport":"http","url":"` + srv.server.URL + `/mcp","enabledTools":[]}}}`
	if _, err := s.ToolsConfigPatchV2(patch); err != nil {
		t.Fatal(err)
	}
	result := runOAuthFlow(t, s, "remote")
	if result["authMode"] != "dcr" {
		t.Fatalf("未配置 CIMD 元数据应回退 DCR：%+v", result)
	}
	if srv.registerHits != 1 {
		t.Fatalf("DCR 应调一次注册：%d", srv.registerHits)
	}
}

// 模拟网络请求结束、刷新结果尚未提交时，另一个窗口刚改了信箱开关。
func TestRefreshPreservesConcurrentMailboxEdit(t *testing.T) {
	srv := newFakeAS(t, true, false)
	root := t.TempDir()
	s := newOAuthService(t, root)
	other := newService(t, root)
	patch := "{\"sources\":{\"remote\":{\"transport\":\"http\",\"url\":\"" + srv.server.URL + "/mcp\",\"enabledTools\":[]}}}"
	if _, err := s.ToolsConfigPatchV2(patch); err != nil {
		t.Fatal(err)
	}
	runOAuthFlow(t, s, "remote")
	seal := s.deps.Seal
	edited := false
	s.deps.Seal = func(plain, description string) (string, error) {
		if !edited {
			edited = true
			if err := other.BridgeSetEnabled(true); err != nil {
				return "", err
			}
		}
		return seal(plain, description)
	}
	if _, err := s.ToolsConfigOAuthRefresh("remote"); err != nil {
		t.Fatal(err)
	}
	if enabled, err := other.BridgeEnabled(); err != nil || !edited || !enabled {
		t.Fatalf("lost mailbox edit: enabled=%v err=%v", enabled, err)
	}
}
