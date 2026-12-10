// mcpauth 测试：httptest 假授权服务器跑完整 OAuth 2.1 流程
// （发现 → 动态注册 → 授权 → 环回回调 → 换 token → 刷新）。
package mcpauth

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAuthServer 假授权服务器：实现 discovery / registration / authorize / token 四个端点。
type fakeAuthServer struct {
	mu            sync.Mutex
	registered    []map[string]any
	issuedCode    string
	codeVerifier  string // 期望的 PKCE verifier（authorize 时记下 challenge 对应的，测试里直接用固定 verifier）
	wantChallenge string
	tokenCalls    int
	refreshCalls  int
	// failS256=false 时元数据声明 code_challenge_methods 是 ["plain"]（应被拒）
	badChallengeMethods bool
}

func (f *fakeAuthServer) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/oauth-authorization-server", func(w http.ResponseWriter, r *http.Request) {
		base := "http://" + r.Host
		meta := map[string]any{
			"issuer":                 base,
			"authorization_endpoint": base + "/authorize",
			"token_endpoint":         base + "/token",
			"registration_endpoint":  base + "/register",
		}
		if f.badChallengeMethods {
			meta["code_challenge_methods_supported"] = []string{"plain"}
		} else {
			meta["code_challenge_methods_supported"] = []string{"S256"}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(meta)
	})
	mux.HandleFunc("/register", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.mu.Lock()
		f.registered = append(f.registered, body)
		f.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"client_id": "client-123"})
	})
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("response_type") != "code" || q.Get("code_challenge_method") != "S256" {
			http.Error(w, "bad authorize request", http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		f.wantChallenge = q.Get("code_challenge")
		f.issuedCode = "code-xyz"
		f.mu.Unlock()
		// 重定向回 redirect_uri，带上 code + state
		redirect := q.Get("redirect_uri") + "?code=code-xyz&state=" + url.QueryEscape(q.Get("state"))
		http.Redirect(w, r, redirect, http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		f.mu.Lock()
		f.tokenCalls++
		f.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.Form.Get("grant_type") {
		case "authorization_code":
			// 校验 PKCE：由测试预先设置 codeVerifier
			if r.Form.Get("code") != "code-xyz" || r.Form.Get("code_verifier") == "" {
				http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "access-1", "refresh_token": "refresh-1", "token_type": "Bearer", "expires_in": 3600,
			})
		case "refresh_token":
			f.mu.Lock()
			f.refreshCalls++
			f.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "access-2", "refresh_token": "refresh-2", "token_type": "Bearer", "expires_in": 3600,
			})
		default:
			http.Error(w, "bad grant", http.StatusBadRequest)
		}
	})
	return mux
}

func TestDiscoverAndLogin(t *testing.T) {
	fake := &fakeAuthServer{}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()

	var opened string
	deps := Deps{
		// 不真的开浏览器：直接拿到授权 URL 内部打一次，再把 302 跟到环回回调
		OpenURL: func(u string) error {
			opened = u
			go func() {
				// 模拟浏览器：GET 授权 URL，跟随重定向到环回地址
				client := &http.Client{Timeout: 5 * time.Second}
				res, err := client.Get(u)
				if err != nil {
					return
				}
				res.Body.Close()
			}()
			return nil
		},
		Now: func() time.Time { return time.Unix(1000, 0) },
	}
	result, err := Login(context.Background(), srv.URL+"/mcp", "CaDt-DataLens", deps)
	if err != nil {
		t.Fatalf("登录失败：%v", err)
	}
	if !strings.Contains(opened, "/authorize") || !strings.Contains(opened, "code_challenge_method=S256") {
		t.Fatalf("授权 URL 不符：%s", opened)
	}
	if result.Token.AccessToken != "access-1" || result.Token.RefreshToken != "refresh-1" {
		t.Fatalf("令牌不符：%+v", result.Token)
	}
	if result.Token.ExpiresAt != 1000+3600 {
		t.Fatalf("到期时间应按 expires_in 计算：%d", result.Token.ExpiresAt)
	}
	if len(fake.registered) != 1 {
		t.Fatalf("应动态注册一次：%d", len(fake.registered))
	}
	redirectURIs, _ := fake.registered[0]["redirect_uris"].([]any)
	if len(redirectURIs) != 1 || !strings.HasPrefix(redirectURIs[0].(string), "http://127.0.0.1:") {
		t.Fatalf("注册的 redirect_uri 应是环回地址：%+v", fake.registered[0])
	}
}

func TestRefresh(t *testing.T) {
	fake := &fakeAuthServer{}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()
	meta, err := Discover(context.Background(), srv.URL+"/mcp", Deps{})
	if err != nil {
		t.Fatal(err)
	}
	tok, err := Refresh(context.Background(), meta, "client-123", "refresh-1", srv.URL+"/mcp", Deps{})
	if err != nil {
		t.Fatalf("刷新失败：%v", err)
	}
	if tok.AccessToken != "access-2" {
		t.Fatalf("刷新令牌不符：%+v", tok)
	}
	if fake.refreshCalls != 1 {
		t.Fatalf("应调用一次刷新：%d", fake.refreshCalls)
	}
}

func TestDiscoverRejectsNonS256(t *testing.T) {
	fake := &fakeAuthServer{badChallengeMethods: true}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()
	if _, err := Discover(context.Background(), srv.URL+"/mcp", Deps{}); err == nil {
		t.Fatal("声明只支持 plain 的服务器应被拒（OAuth 2.1 要求 S256）")
	}
}

func TestLoginRejectsStateMismatch(t *testing.T) {
	// 直接测环回回调的 state 校验：手工起监听，发一个错误 state 的回调。
	redirectURI, wait, closeFn, err := startLoopback(Deps{}, "expected-state")
	if err != nil {
		t.Fatal(err)
	}
	defer closeFn()
	go func() {
		client := &http.Client{Timeout: 3 * time.Second}
		res, _ := client.Get(redirectURI + "?code=evil&state=wrong-state")
		if res != nil {
			res.Body.Close()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := wait(ctx); err == nil {
		t.Fatal("state 不匹配应被拒")
	}
}

func TestDiscoverRejectsHTTPNonLoopback(t *testing.T) {
	// http 非回环端点应被拒（防明文授权码泄露）
	if _, err := Discover(context.Background(), "http://example.com/mcp", Deps{}); err == nil {
		t.Fatal("http 非回环 MCP 端点应被拒")
	}
}
