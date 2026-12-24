package oauthquota

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"datalens/internal/appdata"
)

func TestProviderTable(t *testing.T) {
	p, ok := ProviderByID("sensenova")
	if !ok {
		t.Fatal("sensenova provider 缺失")
	}
	if p.ConsoleOrigin != "https://platform.sensenova.cn" || p.TokenURL == "" || p.JWKSURL == "" {
		t.Fatalf("sensenova 配置不完整：%+v", p)
	}
	if p.RedirectURI != p.ConsoleOrigin || p.UserAgent == "" {
		t.Fatal("RedirectURI / UserAgent 默认值没填")
	}
	if p.EncKeyID == "" || p.IAMLoginPath == "" || p.UsagePath == "" {
		t.Fatal("登录/额度端点缺配置")
	}
	if _, ok := ProviderByID("not-exist"); ok {
		t.Fatal("未注册 provider 不该命中")
	}
}

func TestPKCEPair(t *testing.T) {
	verifier, challenge, err := pkcePair()
	if err != nil {
		t.Fatal(err)
	}
	if len(verifier) < 43 || len(verifier) > 128 {
		t.Fatalf("PKCE verifier 长度越界：%d", len(verifier))
	}
	sum := sha256.Sum256([]byte(verifier))
	want := base64.RawURLEncoding.EncodeToString(sum[:])
	if challenge != want {
		t.Fatalf("challenge 不是 verifier 的 S256：%s != %s", challenge, want)
	}
	// 两次生成必须不同（随机源有效）
	verifier2, _, _ := pkcePair()
	if verifier2 == verifier {
		t.Fatal("两次 PKCE verifier 相同")
	}
}

func TestSealPasswordJWE(t *testing.T) {
	// 生成一把测试 RSA key，按 JWKS 的 n/e 形态喂给 sealPassword，验证 5 段 JWE 结构。
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	n := base64.RawURLEncoding.EncodeToString(key.N.Bytes())
	e := base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes())
	doc, _ := json.Marshal(map[string]any{"keys": []map[string]string{
		{"kid": "test-key", "kty": "RSA", "n": n, "e": e},
	}})
	// 直接设置缓存，避开网络（fetchJWKS 命中缓存即返回）
	setJWKSCache("https://test.jwks", mustParseKeys(t, doc))

	p := Provider{EncKeyID: "test-key", JWKSURL: "https://test.jwks"}
	sealed, err := sealPassword("my-password", p, false)
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(sealed, ".")
	if len(parts) != 5 {
		t.Fatalf("JWE 应有 5 段，实际 %d：%s", len(parts), sealed)
	}
	for i, part := range parts {
		if part == "" {
			t.Fatalf("JWE 第 %d 段为空", i+1)
		}
		if _, err := base64.RawURLEncoding.DecodeString(part); err != nil {
			t.Fatalf("JWE 第 %d 段不是 base64url：%v", i+1, err)
		}
	}
	// header 段解码后是 {"alg":"RSA-OAEP","enc":"A256GCM"}
	header, _ := base64.RawURLEncoding.DecodeString(parts[0])
	if !strings.Contains(string(header), "RSA-OAEP") || !strings.Contains(string(header), "A256GCM") {
		t.Fatalf("JWE header 不符：%s", header)
	}
	// 换 kid 必须报找不到 key
	p.EncKeyID = "missing"
	if _, err := sealPassword("x", p, false); err == nil {
		t.Fatal("换错 kid 应该报错")
	}
}

func mustParseKeys(t *testing.T, raw []byte) []jwksKey {
	t.Helper()
	var doc struct {
		Keys []jwksKey `json:"keys"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return doc.Keys
}

func TestCredentialPathIsolation(t *testing.T) {
	a := credentialsPath("sensenova", "profile-a")
	b := credentialsPath("other-provider", "profile-a")
	if a == b {
		t.Fatal("不同 provider 的凭据路径相同")
	}
	if !strings.Contains(a, "oauth-sensenova") || !strings.HasSuffix(a, ".json") {
		t.Fatalf("凭据路径形态不对：%s", a)
	}
	// 同 provider 不同账号必须落在不同文件：轮换池成员各持独立登录态
	if credentialsPath("sensenova", "profile-a") == credentialsPath("sensenova", "profile-b") {
		t.Fatal("同 provider 不同账号的凭据路径相同（OAuth 会被整组共用）")
	}
	if credentialsPath("../evil", "p") == credentialsPath("evil", "p") {
		t.Fatal("路径穿越清洗失效")
	}
	if credentialsPath("sensenova", "../evil") == credentialsPath("sensenova", "evil") {
		t.Fatal("账号段路径穿越清洗失效")
	}
}

// 旧版凭据按 provider 存：第一个访问它的账号继承，之后旧文件消失，
// 其他账号不再共享同一份登录态。
func TestLegacyCredentialClaim(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("APPDATA", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	// 旧路径写入一份凭据
	legacy := legacyCredentialsPath("sensenova")
	if legacy == "" {
		t.Skip("应用数据目录不可用，跳过")
	}
	if err := os.MkdirAll(filepath.Dir(legacy), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacy, []byte(`{"username":"old","refreshToken":"r1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	first, err := LoadCredential("sensenova", "profile-a")
	if err != nil || first.Username != "old" {
		t.Fatalf("首个账号应继承旧凭据：%+v %v", first, err)
	}
	if _, err := os.Stat(legacy); !os.IsNotExist(err) {
		t.Fatal("认领后旧 provider 级文件应已移走")
	}
	if _, err := LoadCredential("sensenova", "profile-b"); err == nil {
		t.Fatal("第二个账号不该拿到同一份凭据")
	}
}

// 缺账号立刻报错，不回落共享凭据。
func TestCredentialRequiresAccount(t *testing.T) {
	if _, err := LoadCredential("sensenova", ""); !errors.Is(err, ErrNoAccount) {
		t.Fatalf("空账号应报 ErrNoAccount：%v", err)
	}
	if err := SaveCredential("sensenova", "", storedGrant{}); !errors.Is(err, ErrNoAccount) {
		t.Fatalf("空账号写入应报 ErrNoAccount：%v", err)
	}
}

func TestFetchURLGuard(t *testing.T) {
	// 未注册 provider：直接返回带错误文案的 result，不发请求
	result, err := Fetch("not-exist", "p1", "https://example.com")
	if err != nil {
		t.Fatal(err)
	}
	if result.Error == "" || result.Status != 0 {
		t.Fatalf("未注册 provider 应回错误 result：%+v", result)
	}
	// 缺账号：拒绝（不允许回落到共享凭据）
	result, err = Fetch("sensenova", "", "https://platform.sensenova.cn/usage")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(result.Error, "账号") {
		t.Fatalf("缺账号应报错：%+v", result)
	}
	// 注册 provider 但 URL 不在 ConsoleOrigin 下：拒绝
	result, err = Fetch("sensenova", "p1", "https://evil.example.com/usage")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(result.Error, "platform.sensenova.cn") {
		t.Fatalf("跨域 URL 应被拒：%+v", result)
	}
}

// 前缀比较的两个经典绕过：子域拼接与 userinfo 伪装。两种都必须被 sameOrigin 拒掉。
func TestFetchURLGuardPrefixBypass(t *testing.T) {
	cases := []string{
		"https://platform.sensenova.cn.evil.com/x",
		"https://platform.sensenova.cn@evil.com/x",
		"http://platform.sensenova.cn/x",       // scheme 不同
		"https://platform.sensenova.cn:8443/x", // 端口不同
		"https://PLATFORM.SENSENOVA.CN.evil.com/x",
	}
	for _, target := range cases {
		result, err := Fetch("sensenova", "test-account", target)
		if err != nil {
			t.Fatalf("%s: %v", target, err)
		}
		if result.Error == "" {
			t.Fatalf("%s 应被拒，实际放行：%+v", target, result)
		}
	}
	// 正常同源（含大小写差异）仍应通过校验，只是随后会因无凭据而报错
	for _, target := range []string{
		"https://platform.sensenova.cn/x",
		"https://Platform.SenseNova.CN/x",
	} {
		if !sameOrigin(target, "https://platform.sensenova.cn") {
			t.Fatalf("%s 应通过同源校验", target)
		}
	}
}

// 代理偏好（UseProxy）必须跨「登录回写 / 登出」存活：它是环境设置，不是凭据。
// 走 AppData 临时目录，绝不碰真实应用数据。
func TestProxyPreferenceSurvivesGrantRewriteAndLogout(t *testing.T) {
	if appdata.Root() == "" {
		t.Skip("定位不到应用数据目录，跳过凭据落盘用例")
	}
	t.Setenv("AppData", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	const id = "test-proxy-pref"
	const account = "test-account"

	// 1. 未登录也能先开代理偏好（SetProxy 允许写入无 token 的记录）
	if err := SetProxy(id, account, true); err != nil {
		t.Fatalf("SetProxy: %v", err)
	}
	// 2. 登录成功回写新 token 时必须保留偏好（原先漏传字段会把它覆盖回 false）
	if err := saveGrantKeepingProxy(id, account, storedGrant{
		Username:     "tester",
		AccessToken:  "at",
		RefreshToken: "rt",
		ExpiresAt:    1,
	}); err != nil {
		t.Fatalf("saveGrantKeepingProxy: %v", err)
	}
	stored, err := LoadCredential(id, account)
	if err != nil {
		t.Fatalf("LoadCredential: %v", err)
	}
	if !stored.UseProxy {
		t.Fatal("登录回写把代理偏好覆盖掉了")
	}
	if stored.RefreshToken != "rt" {
		t.Fatalf("token 没写进去：%+v", stored)
	}
	// 3. 登出只清 token，偏好保留
	if err := Logout(id, account); err != nil {
		t.Fatalf("Logout: %v", err)
	}
	after, err := LoadCredential(id, account)
	if err != nil {
		t.Fatalf("登出后读取：%v", err)
	}
	if !after.UseProxy {
		t.Fatal("登出把代理偏好一起删了")
	}
	if after.RefreshToken != "" || after.AccessToken != "" {
		t.Fatalf("登出应清空 token：%+v", after)
	}
}

// refresh 被 token 端点判 invalid_grant 时：旧实现删整个凭据文件（连「记住密码」存的密码
// 一起删，表现为「OAuth 总丢」）。现在改成标记 token 失效但保留密码 / 用户名 / 代理偏好。
// 本用例覆盖「没存密码」的分支：token 清空、状态回到未登录，但代理偏好与用户名保留。
func TestRefreshInvalidGrantWithoutPasswordKeepsIdentity(t *testing.T) {
	if appdata.Root() == "" {
		t.Skip("定位不到应用数据目录，跳过凭据落盘用例")
	}
	t.Setenv("AppData", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	srv := invalidGrantServer(t)
	defer srv.Close()

	p := Provider{ID: "test-invalid-grant", TokenURL: srv.URL, Scope: "openid offline offline_access", UserAgent: "test"}
	if err := SaveCredential(p.ID, "acc", storedGrant{
		Username:     "tester",
		AccessToken:  "expired-at",
		RefreshToken: "dead-rt",
		ExpiresAt:    time.Now().Add(-time.Hour).Unix(),
		UseProxy:     true,
	}); err != nil {
		t.Fatal(err)
	}

	_, err := freshAccessToken(p, "acc")
	if !errors.Is(err, ErrInvalidGrant) {
		t.Fatalf("应报 ErrInvalidGrant：%v", err)
	}
	stored, loadErr := LoadCredential(p.ID, "acc")
	if loadErr != nil {
		t.Fatalf("凭据文件不该被删掉（用户名要留着提示是谁）：%v", loadErr)
	}
	if stored.RefreshToken != "" || stored.AccessToken != "" {
		t.Fatalf("失效 token 应已清空：%+v", stored)
	}
	if stored.Username != "tester" {
		t.Fatalf("用户名应保留：%+v", stored)
	}
	if !stored.UseProxy {
		t.Fatal("标记失效时不应顺带丢掉代理偏好")
	}
}

// invalidGrantServer 是一个恒返回 invalid_grant 的 token 端点。
func invalidGrantServer(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_grant","error_description":"refresh token is invalid, expired, revoked"}`))
	}))
}

// 存了密码时，refresh 失效应触发自动重登；重登失败达上限后停止尝试，
// 但**密码必须保留**（作者口径：只提示，不删）——用户改回密码后重新登录即恢复。
func TestAutoReloginKeepsPasswordAfterFailures(t *testing.T) {
	if appdata.Root() == "" {
		t.Skip("定位不到应用数据目录，跳过凭据落盘用例")
	}
	t.Setenv("AppData", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	srv := invalidGrantServer(t)
	defer srv.Close()

	// IAM 端点不存在 → Login 必然失败（模拟「控制台密码已改」）。
	p := Provider{
		ID: "test-auto-relogin", TokenURL: srv.URL, Scope: "openid offline offline_access",
		UserAgent: "test", ConsoleOrigin: srv.URL, IAMOrigin: srv.URL, IAMLoginPath: "/iam/login",
		JWKSURL: srv.URL + "/jwks", EncKeyID: "k", ClientID: "c",
	}
	const account = "acc"
	if err := SaveCredential(p.ID, account, storedGrant{
		Username:     "tester",
		AccessToken:  "expired-at",
		RefreshToken: "dead-rt",
		ExpiresAt:    time.Now().Add(-time.Hour).Unix(),
		Password:     "old-password",
		UseProxy:     true,
	}); err != nil {
		t.Fatal(err)
	}

	// 每次续期都会：refresh 被拒 → 尝试自动重登 → 失败计数 +1。
	for i := 1; i <= maxAutoLoginFailures; i++ {
		_, err := freshAccessToken(p, account)
		if !errors.Is(err, ErrInvalidGrant) {
			t.Fatalf("第 %d 次应报 ErrInvalidGrant：%v", i, err)
		}
		stored, loadErr := LoadCredential(p.ID, account)
		if loadErr != nil {
			t.Fatalf("第 %d 次后凭据文件不该被删：%v", i, loadErr)
		}
		if stored.Password != "old-password" {
			t.Fatalf("第 %d 次后密码必须保留：%+v", i, stored)
		}
		if stored.AutoLoginFailures != i {
			t.Fatalf("第 %d 次后失败计数应为 %d，实际 %d", i, i, stored.AutoLoginFailures)
		}
		if !stored.UseProxy {
			t.Fatalf("第 %d 次后代理偏好应保留", i)
		}
	}

	// 达上限后不再尝试：计数不再增长（否则会拿错密码反复打 IAM 端点触发风控）。
	if _, err := freshAccessToken(p, account); !errors.Is(err, ErrInvalidGrant) {
		t.Fatalf("达上限后仍应报 ErrInvalidGrant：%v", err)
	}
	stored, err := LoadCredential(p.ID, account)
	if err != nil {
		t.Fatal(err)
	}
	if stored.AutoLoginFailures != maxAutoLoginFailures {
		t.Fatalf("达上限后计数不应继续增长：%d", stored.AutoLoginFailures)
	}
	if stored.Password != "old-password" {
		t.Fatal("达上限后密码仍必须保留")
	}
}

// Status 要把「记住密码 / 失败计数 / 已停止自动重登」如实报给前端（登录框据此回填开关与提示）。
// Status 会校验 provider 是否内置，所以这里用内置的 sensenova 直接写凭据。
func TestStatusReportsRememberPasswordAndBlocked(t *testing.T) {
	if appdata.Root() == "" {
		t.Skip("定位不到应用数据目录，跳过凭据落盘用例")
	}
	t.Setenv("AppData", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	const account = "acc"
	if err := SaveCredential("sensenova", account, storedGrant{
		Username:          "tester",
		Password:          "pw",
		AutoLoginFailures: maxAutoLoginFailures,
		UseProxy:          true,
	}); err != nil {
		t.Fatal(err)
	}
	status, err := Status("sensenova", account)
	if err != nil {
		t.Fatal(err)
	}
	if !status.RememberPassword || !status.AutoLoginBlocked {
		t.Fatalf("应报告 rememberPassword=true 且 autoLoginBlocked=true：%+v", status)
	}
	if status.AutoLoginFailures != maxAutoLoginFailures {
		t.Fatalf("失败计数应如实上报：%d", status.AutoLoginFailures)
	}
	if status.LoggedIn {
		t.Fatal("token 已失效，Status 不应报 loggedIn")
	}
	// 没存密码时开关应为关
	if err := SaveCredential("sensenova", "acc2", storedGrant{Username: "u", AccessToken: "at", RefreshToken: "rt"}); err != nil {
		t.Fatal(err)
	}
	plain, err := Status("sensenova", "acc2")
	if err != nil {
		t.Fatal(err)
	}
	if plain.RememberPassword {
		t.Fatal("没存密码时 rememberPassword 应为 false")
	}
	if plain.AutoLoginBlocked {
		t.Fatal("没有失败时 autoLoginBlocked 应为 false")
	}
}

// 手动登录成功必须清零失败计数：用户改回密码后重新登录，自动重登要能立刻恢复。
func TestManualLoginResetsAutoLoginFailures(t *testing.T) {
	if appdata.Root() == "" {
		t.Skip("定位不到应用数据目录，跳过凭据落盘用例")
	}
	t.Setenv("AppData", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	const id = "test-reset-failures"
	const account = "acc"
	if err := SaveCredential(id, account, storedGrant{
		Username:          "tester",
		Password:          "pw",
		AutoLoginFailures: maxAutoLoginFailures,
		UseProxy:          true,
	}); err != nil {
		t.Fatal(err)
	}
	// 直接走 saveGrantKeepingProxy（LoginAndSave 的成功分支就是它）：模拟登录成功后的回写。
	if err := saveGrantKeepingProxy(id, account, storedGrant{
		Username:     "tester",
		AccessToken:  "new-at",
		RefreshToken: "new-rt",
		ExpiresAt:    time.Now().Add(time.Hour).Unix(),
		Password:     "pw",
	}); err != nil {
		t.Fatal(err)
	}
	stored, err := LoadCredential(id, account)
	if err != nil {
		t.Fatal(err)
	}
	if stored.AutoLoginFailures != 0 {
		t.Fatalf("登录成功应清零失败计数：%d", stored.AutoLoginFailures)
	}
	if !stored.UseProxy || stored.Password != "pw" {
		t.Fatalf("登录回写应保留代理偏好与密码：%+v", stored)
	}
}

// 续期路径不传密码：saveGrantKeepingProxy 必须沿用旧密码，否则每次续期都会把密码抹掉。
func TestRefreshKeepsStoredPassword(t *testing.T) {
	if appdata.Root() == "" {
		t.Skip("定位不到应用数据目录，跳过凭据落盘用例")
	}
	t.Setenv("AppData", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	const id = "test-refresh-keep-pw"
	const account = "acc"
	if err := SaveCredential(id, account, storedGrant{
		Username: "tester", Password: "pw", UseProxy: true,
	}); err != nil {
		t.Fatal(err)
	}
	// 续期回写不带 Password（与 freshAccessTokenLocked 的成功分支同形态）
	if err := saveGrantKeepingProxy(id, account, storedGrant{
		Username: "tester", AccessToken: "at", RefreshToken: "rt",
		ExpiresAt: time.Now().Add(time.Hour).Unix(),
	}); err != nil {
		t.Fatal(err)
	}
	stored, err := LoadCredential(id, account)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Password != "pw" {
		t.Fatalf("续期回写把密码抹掉了：%+v", stored)
	}
	if !stored.UseProxy {
		t.Fatal("续期回写把代理偏好抹掉了")
	}
}

// 登出是用户显式动作：密码必须一并清掉（否则用户以为断开了，密码还躺在盘上）。
func TestLogoutClearsStoredPassword(t *testing.T) {
	if appdata.Root() == "" {
		t.Skip("定位不到应用数据目录，跳过凭据落盘用例")
	}
	t.Setenv("AppData", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	const id = "test-logout-pw"
	const account = "acc"
	if err := SaveCredential(id, account, storedGrant{
		Username: "tester", Password: "pw", AccessToken: "at", RefreshToken: "rt",
		ExpiresAt: time.Now().Add(time.Hour).Unix(), UseProxy: true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := Logout(id, account); err != nil {
		t.Fatal(err)
	}
	stored, err := LoadCredential(id, account)
	if err != nil {
		t.Fatalf("登出后读取：%v", err)
	}
	if stored.Password != "" {
		t.Fatalf("登出应清掉保存的密码：%+v", stored)
	}
	if !stored.UseProxy {
		t.Fatal("登出不该清掉代理偏好")
	}
}

// 并发续期只能有一个真正打到 token 端点：Hydra 轮转 refresh token，
// 第二个拿旧 token 去换必被拒（invalid_grant）。
func TestConcurrentRefreshSingleFlight(t *testing.T) {
	if appdata.Root() == "" {
		t.Skip("定位不到应用数据目录，跳过凭据落盘用例")
	}
	t.Setenv("AppData", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != "rt-1" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
			return
		}
		atomic.AddInt32(&hits, 1)
		time.Sleep(50 * time.Millisecond) // 拉长窗口，让并发调用真的撞在一起
		_, _ = w.Write([]byte(`{"access_token":"at-2","refresh_token":"rt-2","expires_in":10800}`))
	}))
	defer srv.Close()

	p := Provider{ID: "test-singleflight", TokenURL: srv.URL, Scope: "openid offline offline_access", UserAgent: "test"}
	if err := SaveCredential(p.ID, "acc", storedGrant{
		AccessToken:  "at-1",
		RefreshToken: "rt-1",
		ExpiresAt:    time.Now().Add(-time.Hour).Unix(),
	}); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tok, err := freshAccessToken(p, "acc")
			if err != nil {
				errs <- err
				return
			}
			if tok != "at-2" {
				errs <- fmt.Errorf("token = %q", tok)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("并发续期失败：%v", err)
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("token 端点应只被请求 1 次，实际 %d 次", got)
	}
	stored, err := LoadCredential(p.ID, "acc")
	if err != nil {
		t.Fatal(err)
	}
	if stored.RefreshToken != "rt-2" {
		t.Fatalf("轮转后的 refresh token 没回写：%+v", stored)
	}
}

// 登录导航的 client 必须按 useProxy 选 transport：企业内网只开代理时，
// 若导航硬走直连，第一步（authorize）就失败，开关等于没有。
func TestLoginClientFollowsProxySwitch(t *testing.T) {
	p, ok := ProviderByID("sensenova")
	if !ok {
		t.Fatal("sensenova provider 缺失")
	}
	plain, err := newClient(p, false)
	if err != nil {
		t.Fatal(err)
	}
	if plain.Transport != http.RoundTripper(noProxyTransport) {
		t.Fatal("useProxy=false 时应直连")
	}
	proxied, err := newClient(p, true)
	if err != nil {
		t.Fatal(err)
	}
	if proxied.Transport != http.RoundTripper(systemProxyTransport) {
		t.Fatal("useProxy=true 时应走系统代理")
	}
}
