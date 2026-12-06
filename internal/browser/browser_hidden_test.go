package browser

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"datalens/internal/netguard"
)

func TestHiddenSessionID(t *testing.T) {
	tests := map[string]bool{
		"abc123":                 false,
		"  abc123  ":             false,
		"":                       true,
		"   ":                    true,
		"a/b":                    true,
		`a\b`:                    true,
		"a\x00b":                 true,
		strings.Repeat("x", 129): true,
	}
	for raw, wantErr := range tests {
		_, err := hiddenSessionID(raw)
		if (err != nil) != wantErr {
			t.Fatalf("hiddenSessionID(%q) err = %v, wantErr %v", raw, err, wantErr)
		}
	}
	if got, _ := hiddenSessionID("  s1  "); got != "s1" {
		t.Fatalf("应去空白，得到 %q", got)
	}
}

// TestHiddenProfileName：命名只有一处真源；会话 id 很长时不能靠截断撞名（共用 profile 会互相误杀进程）。
func TestHiddenProfileName(t *testing.T) {
	if got := hiddenInstanceID("s1"); got != "hidden-s1" {
		t.Fatalf("hiddenInstanceID = %q", got)
	}
	if got := hiddenProfileName("s1"); got != "hidden-s1_h" {
		t.Fatalf("hiddenProfileName = %q", got)
	}
	long1 := strings.Repeat("a", 80) + "1"
	long2 := strings.Repeat("a", 80) + "2"
	n1, n2 := hiddenProfileName(long1), hiddenProfileName(long2)
	if n1 == n2 {
		t.Fatalf("两个不同的长会话 id 得到了同一个 profile 名：%q", n1)
	}
	for _, n := range []string{n1, n2} {
		if len(n) > 64 || !strings.HasPrefix(n, "hidden-") {
			t.Fatalf("profile 名超长或前缀不对：%q", n)
		}
	}
	// 同一个会话多次推导必须稳定（回收时按名字找目录）
	if hiddenProfileName(long1) != n1 {
		t.Fatal("profile 名推导不稳定")
	}
	// 会被清洗的字符不能把两个会话洗成同一个名字
	if hiddenProfileName("a.b") == hiddenProfileName("a_b") || hiddenProfileName("a.b") == hiddenProfileName("a b") {
		t.Fatal("清洗后撞名")
	}
}

func TestHiddenClamps(t *testing.T) {
	if got := hiddenClampWait(0); got != hiddenWaitDefaultMs {
		t.Fatalf("wait 默认值 = %d", got)
	}
	if got := hiddenClampWait(1); got != hiddenWaitMinMs {
		t.Fatalf("wait 下限 = %d", got)
	}
	if got := hiddenClampWait(10 * 60 * 1000); got != hiddenWaitMaxMs {
		t.Fatalf("wait 上限 = %d", got)
	}
	if got := hiddenClampChars(0); got != hiddenCharsDefault {
		t.Fatalf("chars 默认值 = %d", got)
	}
	if got := hiddenClampChars(10 * hiddenCharsMax); got != hiddenCharsMax {
		t.Fatalf("chars 上限 = %d", got)
	}
}

// TestHiddenSchemeAllowed：导航方案白名单——外部协议一律不放行。
func TestHiddenSchemeAllowed(t *testing.T) {
	allow := []string{"http://a/", "https://a/", "HTTP://a/", "file:///C:/x.html", "about:blank", "data:text/plain,hi", "blob:https://a/1", "/relative/path", "page.html", "#frag"}
	deny := []string{"javascript:alert(1)", "mailto:x@y", "cadt-spike-nope://probe", "ms-settings:about", "edge://settings", "chrome://flags", "view-source:http://a/", "ftp://a/", "ws://a/", "wss://a/"}
	for _, u := range allow {
		if !hiddenSchemeAllowed(u) {
			t.Fatalf("%q 应放行", u)
		}
	}
	for _, u := range deny {
		if hiddenSchemeAllowed(u) {
			t.Fatalf("%q 应拒绝", u)
		}
	}
}

func TestHiddenCheckURL(t *testing.T) {
	called := map[string]bool{}
	validate := func(_ context.Context, raw string) error {
		called[raw] = true
		if strings.Contains(raw, "localhost") {
			return errors.New("只允许访问公网地址")
		}
		return nil
	}
	deps := Deps{ValidateURL: validate}
	ctx := context.Background()

	// 校验的和导航的必须是同一个串：修剪过空白、原样下传
	target, err := hiddenCheckURL(deps, ctx, "  https://example.com/a?b=1  ")
	if err != nil || target != "https://example.com/a?b=1" {
		t.Fatalf("公网地址应交给校验器放行并原样返回：%q，%v", target, err)
	}
	if !called["https://example.com/a?b=1"] {
		t.Fatal("http(s) 地址必须过宿主注入的校验器")
	}
	if _, err := hiddenCheckURL(deps, ctx, "http://localhost:8080/"); err == nil {
		t.Fatal("校验器拒绝的地址应被拒")
	}
	called = map[string]bool{}
	// 只认「file:///盘符/路径」一种拼写（主机名可写 localhost），返回规范化后的地址
	for raw, want := range map[string]string{
		"file:///C:/work/a.html":               "file:///C:/work/a.html",
		"file://localhost/C:/work/a.html":      "file:///C:/work/a.html",
		"FILE:///C:/x%20y.html?q=1#frag":       "file:///C:/x%20y.html?q=1#frag",
		"file:///C:/%E5%B7%A5%E4%BD%9C/a.html": "file:///C:/%E5%B7%A5%E4%BD%9C/a.html",
		"file:///C:/工作/项目/a.html":              "file:///C:/%E5%B7%A5%E4%BD%9C/%E9%A1%B9%E7%9B%AE/a.html",
	} {
		if got, err := hiddenCheckURL(deps, ctx, raw); err != nil || got != want {
			t.Fatalf("hiddenCheckURL(%q) = %q, %v；应为 %q", raw, got, err, want)
		}
	}
	if len(called) != 0 {
		t.Fatal("file:// 不该走 http 公网校验器")
	}
	for _, raw := range []string{
		"file://server/share/a.html", // UNC：能摸到内网共享
		"file://192.168.1.1/x",
		`file:\\server\share\a.html`, // 反斜杠：net/url 当不透明串放行，Chromium 当 \\server\share
		"file:////server/share/x",    // 路径以 // 开头
		"file:///C:/x%5Cy.html",      // 编码过的反斜杠
		"file:/C:/x",                 // 省略 //
		"file:C:/x",                  // 不透明串
		"file:///C/xx",               // 没有盘符
		"file://user:pass@localhost/x",
		"javascript:alert(1)",
		"ftp://8.8.8.8/",
		"about:blank",
		"",
		"   ",
	} {
		if got, err := hiddenCheckURL(deps, ctx, raw); err == nil {
			t.Fatalf("%q 应被拒绝，实际放行为 %q", raw, got)
		}
	}
	// fail-closed：没注入校验器时 http(s) 一律拒绝，file:// 不受影响
	if _, err := hiddenCheckURL(Deps{}, ctx, "https://example.com/"); !errors.Is(err, errHiddenNoDeps) {
		t.Fatalf("没注入校验器应拒绝 http(s)，实际：%v", err)
	}
	if _, err := hiddenCheckURL(Deps{}, ctx, "file:///C:/x"); err != nil {
		t.Fatalf("file:// 不依赖校验器：%v", err)
	}
}

func TestHiddenIsUNCFile(t *testing.T) {
	for _, uri := range []string{"file://server/share/x", "file://192.168.1.1/c$/x", "file://host:445/share", "FILE://server/share/x", "file://server"} {
		if !hiddenIsUNCFile(uri) {
			t.Fatalf("%q 是网络共享形态的 file://", uri)
		}
	}
	for _, uri := range []string{"file:///C:/x", "file://localhost/C:/x", "file:///C:/dir/server/x", "file://LOCALHOST/C$/x", "https://server/share", "about:blank", "", "file:C:/x"} {
		if hiddenIsUNCFile(uri) {
			t.Fatalf("%q 不是网络共享", uri)
		}
	}
	if hiddenFileKey("file:///D:/A/b.html?x=1#y") != "file:///d:/a/b.html" {
		t.Fatalf("hiddenFileKey = %q", hiddenFileKey("file:///D:/A/b.html?x=1#y"))
	}
	// document.contentType 恒为小写（规范如此）
	for _, ct := range []string{"", "text/html", "application/xhtml+xml"} {
		if !hiddenTextDocument(ct) {
			t.Fatalf("%q 是会有文本的文档", ct)
		}
	}
	for _, ct := range []string{"image/png", "application/pdf", "image/svg+xml", "text/xml", "application/json"} {
		if hiddenTextDocument(ct) {
			t.Fatalf("%q 不会有脚本渲染出的文本", ct)
		}
	}
}

// TestHiddenProxyBodyPinned：代理合成响应的正文与浏览器侧的判定逐字一致。两边各改各的，
// 「被代理拒绝」就会被当成页面正文交给模型。
func TestHiddenProxyBodyPinned(t *testing.T) {
	if hiddenProxyRefusal != netguard.ProxyRefusalBody || hiddenProxyError != netguard.ProxyErrorBody {
		t.Fatalf("代理正文与浏览器侧常量不一致：%q / %q", netguard.ProxyRefusalBody, netguard.ProxyErrorBody)
	}
	if refusal, isProxy := hiddenIsProxyRefusal(netguard.ProxyRefusalBody); !refusal || !isProxy {
		t.Fatalf("403 正文应判为「被拒」：%v %v", refusal, isProxy)
	}
	if refusal, isProxy := hiddenIsProxyRefusal("  " + netguard.ProxyErrorBody + "\n"); refusal || !isProxy {
		t.Fatalf("502 正文应判为「转发失败」而不是「被拒」：%v %v", refusal, isProxy)
	}
	if _, isProxy := hiddenIsProxyRefusal("<html>blocked by netguard</html>"); isProxy {
		t.Fatal("普通页面正文不该被当成代理响应")
	}
}

// TestHiddenGuardScripts：三段守卫脚本的关键面必须在（摘掉的属性不可写、不可重配）。
func TestHiddenGuardScripts(t *testing.T) {
	for _, want := range []string{"'RTCPeerConnection'", "'webkitRTCPeerConnection'", "configurable:false", "value:undefined"} {
		if !strings.Contains(hiddenWebRTCGuardScript, want) {
			t.Fatalf("WebRTC 守卫缺 %q", want)
		}
	}
	for _, want := range []string{"def('print'", "def('open'", "execCommand"} {
		if !strings.Contains(hiddenUIGuardScript, want) {
			t.Fatalf("界面守卫缺 %q", want)
		}
	}
	// Worker 不摘：实测 Worker 里拿不到 RTCPeerConnection，摘了只会白白破坏用 Worker 的正常页面
	if strings.Contains(hiddenUIGuardScript, "'Worker'") {
		t.Fatal("界面守卫不应替换 Worker")
	}
	if !strings.Contains(hiddenProbeScript, "document.contentType") || !strings.Contains(hiddenProbeScript, "document.readyState") {
		t.Fatal("探针应同时取文档类型与 readyState")
	}
}

func TestHiddenDecodePage(t *testing.T) {
	// 占位符按位置格式化后不应残留指令；上限落在各自的位置上
	script := fmt.Sprintf(hiddenExtractScript, 12000, hiddenTitleCharsMax, hiddenLinksMax, hiddenLinkCharsMax)
	if strings.Contains(script, "%[") || !strings.Contains(script, "var max=12000") ||
		!strings.Contains(script, "links.length<50") || !strings.Contains(script, "h.length>500") || !strings.Contains(script, "slice(0,300)") {
		t.Fatalf("取文本脚本格式化后有残留占位或上限不对：%s", script)
	}
	// 模拟 ExecuteScript 的返回：外层是 JSON 字符串字面量
	inner := `{"title":"T","url":"https://a/","truncated":true,"text":"hello","links":["https://a/1","https://a/2"]}`
	page, err := hiddenDecodePage(encodeJSONString(inner))
	if err != nil {
		t.Fatal(err)
	}
	if page.Title != "T" || page.URL != "https://a/" || !page.Truncated || page.Text != "hello" || len(page.Links) != 2 {
		t.Fatalf("解码结果不对：%+v", page)
	}
	// links 缺失 / 为 null 时给空切片，绑定返回值里不出现 null
	empty, err := hiddenDecodePage(encodeJSONString(`{"title":"","url":"about:blank","text":"","links":null}`))
	if err != nil || empty.Links == nil {
		t.Fatalf("links 为 null 时应是空切片：%+v（err=%v）", empty, err)
	}
	for _, bad := range []string{"not json", `"plain string"`, `42`} {
		if _, err := hiddenDecodePage(bad); err == nil {
			t.Fatalf("%q 不应解码成功", bad)
		}
	}
	p, err := hiddenDecodeProbe(encodeJSONString(`{"rs":"complete","n":12}`))
	if err != nil || p.RS != "complete" || p.N != 12 {
		t.Fatalf("探针解码不对：%+v（err=%v）", p, err)
	}
}

func TestHiddenResult(t *testing.T) {
	page := hiddenPage{Title: "T", URL: "u", Text: "x", Links: []string{"l"}, Truncated: true}
	got := hiddenResult(page, true, 1500*time.Millisecond)
	if got["title"] != "T" || got["settled"] != true || got["truncated"] != true || got["elapsedMs"] != int64(1500) {
		t.Fatalf("hiddenResult = %#v", got)
	}
	if links, ok := got["links"].([]string); !ok || len(links) != 1 {
		t.Fatalf("links 类型不对：%#v", got["links"])
	}
}

func TestHiddenWebErrorHint(t *testing.T) {
	// 枚举顺序对照 WebView2.h 的 COREWEBVIEW2_WEB_ERROR_STATUS：错一位提示就全错
	want := map[int32]string{
		1: "证书上的域名与地址不符", 2: "证书已过期", 3: "客户端证书有错误", 4: "证书已被吊销", 5: "证书无效",
		6: "服务器不可达", 7: "连接超时", 8: "服务器返回了无效响应", 9: "连接被中止", 10: "连接被重置",
		11: "网络已断开", 12: "无法连接到服务器", 13: "域名无法解析", 14: "操作被取消", 15: "重定向失败",
		16: "服务器返回了意外错误", 17: "站点要求登录认证", 18: "代理要求认证",
	}
	for status, hint := range want {
		if got := hiddenWebErrorHint(status); got != hint {
			t.Fatalf("WebErrorStatus=%d 的提示是 %q，应为 %q", status, got, hint)
		}
	}
	if hiddenWebErrorHint(0) != "未知错误" || hiddenWebErrorHint(999) != "未知错误" {
		t.Fatal("枚举外的状态应为未知错误")
	}
}

// encodeJSONString 把 s 编码成 JSON 字符串字面量（等价于 ExecuteScript 对字符串返回值的包装）。
func encodeJSONString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}
