package aicatalog

// v2_test.go：模型目录 v2 票据同步与单槽缓存的表驱动测试（不碰真实 appdata / 网络 / 付费端点）。

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func v2Text(revision int64, id string) string {
	return `{"schemaVersion":2,"revision":` + itoa(revision) + `,"source":"test","profiles":{},"models":[{"id":"` + id + `"}]}`
}

func itoa(n int64) string {
	raw, _ := json.Marshal(n)
	return string(raw)
}

type v2TestEnv struct {
	root  string
	now   time.Time
	svc   *Service
	paths *v2TestPaths
	// current 是 /v2 路由当前返回的目录原文（同一同步地址可以发布不同 revision）。
	current string
}

type v2TestPaths struct {
	url       string
	altURL    string
	diskV2    string
	diskV1    string
	server    *httptest.Server
	responses map[string]string
}

func newV2TestEnv(t *testing.T) *v2TestEnv {
	t.Helper()
	responses := map[string]string{
		"/v2-sourceb": v2Text(1, "b1"),
		"/v1":         sampleCatalog,
		"/html":       `<html>not json</html>`,
		"/schema3":    `{"schemaVersion":3,"revision":1,"profiles":{},"models":[{"id":"m1"}]}`,
		"/noversion":  `{"revision":1,"profiles":{},"models":[{"id":"m1"}]}`,
		"/rev0":       `{"schemaVersion":2,"revision":0,"profiles":{},"models":[{"id":"m1"}]}`,
		"/revfloat":   `{"schemaVersion":2,"revision":1.5,"profiles":{},"models":[{"id":"m1"}]}`,
		"/revhuge":    `{"schemaVersion":2,"revision":9007199254740992,"profiles":{},"models":[{"id":"m1"}]}`,
		"/nomodels":   `{"schemaVersion":2,"revision":1,"profiles":{},"models":[]}`,
		"/noid":       `{"schemaVersion":2,"revision":1,"profiles":{},"models":[{"vendor":"x"}]}`,
		"/noprofiles": `{"schemaVersion":2,"revision":1,"models":[{"id":"m1"}]}`,
		"/big":        v2Text(1, "m1") + strings.Repeat(" ", modelCatalogFileMax+16),
	}
	root := t.TempDir()
	env := &v2TestEnv{root: root, now: time.Unix(1_760_000_000, 0), current: v2Text(1, "m1")}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v2" {
			_, _ = w.Write([]byte(env.current))
			return
		}
		if body, ok := responses[r.URL.Path]; ok {
			_, _ = w.Write([]byte(body))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(server.Close)
	env.svc = New(Deps{AppDataDir: func() string { return root }, Version: "v2-test", Now: func() time.Time { return env.now }})
	env.paths = &v2TestPaths{
		url: server.URL + "/v2", altURL: server.URL + "/v2-sourceb",
		diskV2: filepath.Join(root, "model-catalog.v2.json"), diskV1: filepath.Join(root, "model-catalog.json"),
		server: server, responses: responses,
	}
	return env
}

// publish 让同一同步地址 /v2 依次发布不同内容（来源键不变）。
func (e *v2TestEnv) publish(text string) {
	e.current = text
}

func mustFetch(t *testing.T, svc *Service, url string) *TicketV2 {
	t.Helper()
	ticket, err := svc.AIModelCatalogFetchV2(url)
	if err != nil {
		t.Fatalf("fetch %s 失败：%v", url, err)
	}
	return ticket
}

func mustCommit(t *testing.T, svc *Service, ticket string) *BlobV2 {
	t.Helper()
	blob, err := svc.AIModelCatalogCommitV2(ticket)
	if err != nil {
		t.Fatalf("commit 失败：%v", err)
	}
	return blob
}

func TestV2TicketFlowAndCache(t *testing.T) {
	env := newV2TestEnv(t)
	ticket := mustFetch(t, env.svc, env.paths.url)
	if len(ticket.Ticket) != 32 {
		t.Fatalf("票据应为 32 位 hex，得到 %q", ticket.Ticket)
	}
	if ticket.Revision != 1 || ticket.Text != env.current {
		t.Fatalf("票据应带原文与 revision：%+v", ticket)
	}
	if len(ticket.SourceKey) != 64 {
		t.Fatalf("来源键应为 SHA-256 hex：%q", ticket.SourceKey)
	}
	// 提交前不落盘
	if _, err := os.Stat(env.paths.diskV2); !os.IsNotExist(err) {
		t.Fatalf("提交前不应写缓存：%v", err)
	}
	blob := mustCommit(t, env.svc, ticket.Ticket)
	if blob.Revision != 1 || blob.Text != ticket.Text || blob.FetchedAt != env.now.Unix() {
		t.Fatalf("提交返回不符：%+v", blob)
	}
	// 同源（含首尾空白）命中；不同源（含查询串）为空
	if got, err := env.svc.AIModelCatalogCachedV2(env.paths.url); err != nil || got.Text != ticket.Text || got.Revision != 1 {
		t.Fatalf("缓存应按来源命中：%+v err=%v", got, err)
	}
	if got, err := env.svc.AIModelCatalogCachedV2("  " + env.paths.url + "  "); err != nil || got.Text != ticket.Text {
		t.Fatalf("首尾空白不影响来源键：%+v err=%v", got, err)
	}
	if got, err := env.svc.AIModelCatalogCachedV2(env.paths.url + "?mirror=1"); err != nil || got.Text != "" {
		t.Fatalf("查询串不同应视为另一来源：%+v err=%v", got, err)
	}
	if got, err := env.svc.AIModelCatalogCachedV2(env.paths.altURL); err != nil || got.Text != "" {
		t.Fatalf("切源后未命中旧槽：%+v err=%v", got, err)
	}
	// 磁盘封装不写原 URL / 主机名，只有来源键
	raw, err := os.ReadFile(env.paths.diskV2)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "127.0.0.1") || strings.Contains(string(raw), "/v2") {
		t.Fatalf("磁盘缓存不得出现原 URL：%s", string(raw))
	}
	var stored storedV2
	if err := json.Unmarshal(raw, &stored); err != nil {
		t.Fatalf("封装不是合法 JSON：%v", err)
	}
	if stored.SourceKey != ticket.SourceKey || stored.Revision != 1 || stored.FetchedAt != env.now.Unix() {
		t.Fatalf("封装内容不符：%+v", stored)
	}
	// v1 缓存不受影响
	if got, err := env.svc.AIModelCatalogCached(); err != nil || got.Text != "" {
		t.Fatalf("v2 提交不应写 v1 缓存：%+v err=%v", got, err)
	}
}

func TestV2FetchRejectsBadInputs(t *testing.T) {
	env := newV2TestEnv(t)
	for _, path := range []string{"/html", "/schema3", "/noversion", "/rev0", "/revfloat", "/revhuge", "/nomodels", "/noid", "/noprofiles", "/big", "/missing"} {
		if _, err := env.svc.AIModelCatalogFetchV2(env.paths.server.URL + path); err == nil {
			t.Fatalf("%s 应被拒绝", path)
		}
	}
	for _, bad := range []string{"", "   ", "file:///C:/windows/win.ini", "ftp://example.com/catalog.v2.json"} {
		if _, err := env.svc.AIModelCatalogFetchV2(bad); err == nil {
			t.Fatalf("%q 应被拒绝", bad)
		}
	}
	if _, err := env.svc.AIModelCatalogFetchV2(env.paths.url); err != nil {
		t.Fatalf("合法 v2 应通过：%v", err)
	}
}

func TestV2CommitRevisionAndContentRules(t *testing.T) {
	env := newV2TestEnv(t)
	// 先由实例 1 在同一同步地址写入 revision 5
	env.publish(v2Text(5, "m1"))
	mustCommit(t, env.svc, mustFetch(t, env.svc, env.paths.url).Ticket)
	// 新实例（模拟重启 / 另一窗口已落盘）按磁盘槽比较
	svc2 := New(Deps{AppDataDir: func() string { return env.root }, Version: "v2-test", Now: func() time.Time { return env.now }})
	env.publish(v2Text(4, "m1"))
	if _, err := svc2.AIModelCatalogCommitV2(mustFetch(t, svc2, env.paths.url).Ticket); err == nil || !strings.Contains(err.Error(), "过旧") {
		t.Fatalf("旧 revision 应被拒绝：%v", err)
	}
	env.publish(`{"schemaVersion":2,"revision":5,"source":"changed","profiles":{},"models":[{"id":"m1"}]}`)
	if _, err := svc2.AIModelCatalogCommitV2(mustFetch(t, svc2, env.paths.url).Ticket); err == nil || !strings.Contains(err.Error(), "不一致") {
		t.Fatalf("同 revision 不同原文应被拒绝：%v", err)
	}
	// 同 revision 同原文 → 只刷新时间
	env.publish(v2Text(5, "m1"))
	before := mustCached(t, svc2, env.paths.url)
	env.now = env.now.Add(30 * time.Second)
	refreshed := mustCommit(t, svc2, mustFetch(t, svc2, env.paths.url).Ticket)
	if refreshed.FetchedAt != env.now.Unix() || refreshed.Text != before.Text || refreshed.Revision != 5 {
		t.Fatalf("同版同内容应只刷新时间：%+v", refreshed)
	}
	// 更高 revision → 替换
	env.publish(v2Text(6, "m1"))
	next := mustCommit(t, svc2, mustFetch(t, svc2, env.paths.url).Ticket)
	if next.Revision != 6 {
		t.Fatalf("新 revision 应替换：%+v", next)
	}
	if got := mustCached(t, svc2, env.paths.url); got.Revision != 6 {
		t.Fatalf("替换后缓存应更新：%+v", got)
	}
}

func mustCached(t *testing.T, svc *Service, url string) *BlobV2 {
	t.Helper()
	got, err := svc.AIModelCatalogCachedV2(url)
	if err != nil || got.Text == "" {
		t.Fatalf("读取缓存 %s 失败：%+v err=%v", url, got, err)
	}
	return got
}

func TestV2TicketExpiryConsumeAndCap(t *testing.T) {
	env := newV2TestEnv(t)
	// 过期：60 秒后拒绝
	expired := mustFetch(t, env.svc, env.paths.url)
	env.now = env.now.Add(61 * time.Second)
	if _, err := env.svc.AIModelCatalogCommitV2(expired.Ticket); err == nil {
		t.Fatal("过期票据应被拒绝")
	}
	// 已消费票据拒绝（第二次提交）
	first := mustFetch(t, env.svc, env.paths.url)
	mustCommit(t, env.svc, first.Ticket)
	if _, err := env.svc.AIModelCatalogCommitV2(first.Ticket); err == nil {
		t.Fatal("已消费票据应被拒绝")
	}
	if _, err := env.svc.AIModelCatalogCommitV2("not-a-ticket"); err == nil {
		t.Fatal("未知票据应被拒绝")
	}
	if _, err := env.svc.AIModelCatalogCommitV2("  "); err == nil {
		t.Fatal("空票据应被拒绝")
	}
	// 最多保留 4 份：第 5 次 fetch 淘汰最早的票据
	env2 := newV2TestEnv(t)
	var tickets []*TicketV2
	for i := 0; i < 5; i++ {
		tickets = append(tickets, mustFetch(t, env2.svc, env2.paths.url))
	}
	if _, err := env2.svc.AIModelCatalogCommitV2(tickets[0].Ticket); err == nil {
		t.Fatal("超出 4 份后最早的票据应被淘汰")
	}
	// 其余仍可用：先提交最新一张会挡住更早的（序号规则），单独测试序号规则如下。
	if _, err := env2.svc.AIModelCatalogCommitV2(tickets[4].Ticket); err != nil {
		t.Fatalf("最新票据应可提交：%v", err)
	}
}

func TestV2OlderFetchCannotOverwriteAfterNewerCommit(t *testing.T) {
	env := newV2TestEnv(t)
	env.publish(v2Text(4, "m1"))
	older := mustFetch(t, env.svc, env.paths.url)
	env.publish(v2Text(8, "m1"))
	newer := mustFetch(t, env.svc, env.paths.url)
	if _, err := env.svc.AIModelCatalogCommitV2(newer.Ticket); err != nil {
		t.Fatalf("新请求提交失败：%v", err)
	}
	if _, err := env.svc.AIModelCatalogCommitV2(older.Ticket); err == nil || !strings.Contains(err.Error(), "更新的同步") {
		t.Fatalf("已提交更新请求后应拒绝旧请求覆盖单槽：%v", err)
	}
	got := mustCached(t, env.svc, env.paths.url)
	if got.Revision != 8 {
		t.Fatalf("单槽应保留新提交：%+v", got)
	}
}

func TestV2CorruptCacheFallsBackAndIsNotFloor(t *testing.T) {
	env := newV2TestEnv(t)
	t.Run("坏 JSON 按无缓存处理", func(t *testing.T) {
		if err := os.WriteFile(env.paths.diskV2, []byte("{broken"), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := env.svc.AIModelCatalogCachedV2(env.paths.url)
		if err != nil || got.Text != "" || got.Revision != 0 {
			t.Fatalf("损坏缓存应返回空对象：%+v err=%v", got, err)
		}
		// 损坏槽不作为版本下限：revision 1 候选可直接落盘
		blob := mustCommit(t, env.svc, mustFetch(t, env.svc, env.paths.url).Ticket)
		if blob.Revision != 1 {
			t.Fatalf("损坏槽不应拦下合法候选：%+v", blob)
		}
	})
	t.Run("解包原文超 2 MiB 视为损坏", func(t *testing.T) {
		huge := storedV2{SourceKey: catalogSourceKey(env.paths.url), Revision: 9, FetchedAt: env.now.Unix(), Text: strings.Repeat("x", modelCatalogFileMax+1)}
		raw, _ := json.Marshal(huge)
		if len(raw) > modelCatalogV2EnvelopeMax {
			t.Fatalf("测试构造超过封装上限：%d", len(raw))
		}
		if err := os.WriteFile(env.paths.diskV2, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := env.svc.AIModelCatalogCachedV2(env.paths.url)
		if err != nil || got.Text != "" {
			t.Fatalf("超限原文应视为损坏：%+v err=%v", got, err)
		}
		// revision 1 候选可覆盖损坏槽（不被 9 压住）
		blob := mustCommit(t, env.svc, mustFetch(t, env.svc, env.paths.url).Ticket)
		if blob.Revision != 1 {
			t.Fatalf("损坏槽不作为版本下限：%+v", blob)
		}
	})
	t.Run("封装文件本身超限按损坏处理", func(t *testing.T) {
		if err := os.WriteFile(env.paths.diskV2, []byte(strings.Repeat(" ", modelCatalogV2EnvelopeMax+1)), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := env.svc.AIModelCatalogCachedV2(env.paths.url)
		if err != nil || got.Text != "" {
			t.Fatalf("超限封装应视为损坏：%+v err=%v", got, err)
		}
	})
}

func TestV2SourceSwitchReplacesAndKeepsIndependentRevisions(t *testing.T) {
	env := newV2TestEnv(t)
	// 来源 A（官方序列）写入 revision 5
	env.publish(v2Text(5, "m1"))
	mustCommit(t, env.svc, mustFetch(t, env.svc, env.paths.url).Ticket)
	// 切到来源 B（自定义源，revision 独立从 1 开始）→ 替换单槽
	blob := mustCommit(t, env.svc, mustFetch(t, env.svc, env.paths.altURL).Ticket)
	if blob.Revision != 1 {
		t.Fatalf("自定义源应独立计版本：%+v", blob)
	}
	if got, err := env.svc.AIModelCatalogCachedV2(env.paths.url); err != nil || got.Text != "" {
		t.Fatalf("切源后旧来源缓存应未命中（从内置启动）：%+v err=%v", got, err)
	}
	if got, err := env.svc.AIModelCatalogCachedV2(env.paths.altURL); err != nil || got.Revision != 1 {
		t.Fatalf("当前来源应命中：%+v err=%v", got, err)
	}
	// 查询串不同视为不同来源键
	keyA := catalogSourceKey(env.paths.altURL)
	keyB := catalogSourceKey(env.paths.altURL + "?x=1")
	if keyA == keyB {
		t.Fatal("查询串不同应得到不同来源键")
	}
}

func TestV2WriteFailureSurfacesError(t *testing.T) {
	env := newV2TestEnv(t)
	if err := os.MkdirAll(env.paths.diskV2, 0o755); err != nil {
		t.Fatal(err)
	}
	ticket := mustFetch(t, env.svc, env.paths.url)
	if _, err := env.svc.AIModelCatalogCommitV2(ticket.Ticket); err == nil {
		t.Fatal("缓存路径是目录时提交应报错")
	}
	if _, err := os.Stat(env.paths.diskV2); err != nil {
		t.Fatalf("目录应保留：%v", err)
	}
}

func TestV1SyncRejectsV2Catalog(t *testing.T) {
	env := newV2TestEnv(t)
	ctx := context.Background()
	if _, err := fetch(ctx, env.paths.server.URL+"/schema3", "test"); err == nil {
		t.Fatal("未知 schemaVersion 不得写入 v1")
	}
	if _, err := env.svc.AIModelCatalogSync(env.paths.url); err == nil {
		t.Fatal("旧同步入口遇 schemaVersion=2 应拒绝")
	}
	if _, err := os.Stat(env.paths.diskV1); !os.IsNotExist(err) {
		t.Fatalf("被拒的 v2 内容不得写入 v1 缓存：%v", err)
	}
	// 先有合法 v1 缓存，再被拒不得覆盖
	if _, err := env.svc.AIModelCatalogSync(env.paths.server.URL + "/v1"); err != nil {
		t.Fatalf("合法 v1 同步应成功：%v", err)
	}
	env.publish(v2Text(2, "m1"))
	if _, err := env.svc.AIModelCatalogSync(env.paths.url); err == nil {
		t.Fatal("v2 内容不得覆盖已有 v1 缓存")
	}
	if got, err := env.svc.AIModelCatalogCached(); err != nil || got.Text != sampleCatalog {
		t.Fatalf("已有 v1 缓存应保留：%+v err=%v", got, err)
	}
}
