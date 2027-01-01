package webtools

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"datalens/internal/aitransport"
)

// 公网地址判定与 URL 预检的完整放行 / 拒绝表已随判定逻辑迁到 netguard
// （TestIsPublicIP / TestValidatePublicURL）。这里只钉住「联网工具确实走的是那一份」。
func TestWebValidateURLDelegatesToNetguard(t *testing.T) {
	tests := []struct {
		raw     string
		wantErr bool
	}{
		{"https://8.8.8.8/x", false},
		{"http://127.0.0.1/", true},
		{"http://localhost:8080/", true},
		{"https://[::1]/", true},
		{"ftp://8.8.8.8/", true},
		{"", true},
	}
	for _, tt := range tests {
		_, err := webValidateURL(context.Background(), tt.raw)
		if (err != nil) != tt.wantErr {
			t.Fatalf("webValidateURL(%q) err = %v, wantErr %v", tt.raw, err, tt.wantErr)
		}
	}
}

// searchBodyRetryable：只有「空 body / EOF」才值得重试（Bing 会偶发 200 空响应）。
func TestSearchBodyRetryable(t *testing.T) {
	cases := []struct {
		name string
		body string
		err  error
		want bool
	}{
		{"空 body", "", io.EOF, true},
		{"只有空白", " \r\n\t", io.EOF, true},
		{"EOF 但 body 非空", "<rss>", io.EOF, true},
		{"HTML 错误页", "<html>busy</html>", errors.New("syntax error"), false},
		{"正常 RSS", "<rss><channel/></rss>", nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := searchBodyRetryable([]byte(tc.body), tc.err); got != tc.want {
				t.Fatalf("searchBodyRetryable(%q, %v) = %v, want %v", tc.body, tc.err, got, tc.want)
			}
		})
	}
}

func TestWebParseBingRSS(t *testing.T) {
	raw := `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel><title>必应：wails</title>
<item>
  <title>Wails &amp; Go</title>
  <link>https://wails.io/zh-Hans/</link>
  <description><![CDATA[<p>Hello <b>Wails</b></p><script>bad()</script>]]></description>
  <pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate>
</item>
<item>
  <title>非法链接</title>
  <link>javascript:alert(1)</link>
  <description>x</description>
</item>
</channel></rss>`
	results, err := webParseBingRSS([]byte(raw), 10)
	if err != nil {
		t.Fatalf("parse failed: %v", err)
	}
	if len(results) != 1 {
		t.Fatalf("results = %d, want 1: %+v", len(results), results)
	}
	got := results[0]
	if got["title"] != "Wails & Go" {
		t.Fatalf("title = %q", got["title"])
	}
	if got["url"] != "https://wails.io/zh-Hans/" {
		t.Fatalf("url = %q", got["url"])
	}
	if strings.Contains(got["snippet"], "bad()") || !strings.Contains(got["snippet"], "Hello Wails") {
		t.Fatalf("snippet = %q", got["snippet"])
	}
}

func TestWebExtractHTML(t *testing.T) {
	page := `<html><head><title>测试 &amp; 页面</title><meta charset="gbk"></head>
<body><nav>导航菜单</nav><h1>标题</h1>
<p>正文&nbsp;内容 <a href="/docs/a.html">文档A</a></p>
<script>alert(1)</script><footer>页脚</footer></body></html>`
	title, text, links := webExtractHTML(page, "https://example.com/page.html")
	if title != "测试 & 页面" {
		t.Fatalf("title = %q", title)
	}
	if !strings.Contains(text, "标题") || !strings.Contains(text, "正文 内容") {
		t.Fatalf("text = %q", text)
	}
	if strings.Contains(text, "导航菜单") || strings.Contains(text, "alert(1)") {
		t.Fatalf("text contains dropped block: %q", text)
	}
	if len(links) != 1 {
		t.Fatalf("links = %+v", links)
	}
	if links[0]["url"] != "https://example.com/docs/a.html" || links[0]["text"] != "文档A" {
		t.Fatalf("link = %+v", links[0])
	}
}

func TestWebSniffCharset(t *testing.T) {
	raw := []byte(`<html><head><meta charset="gb2312"><title>x</title></head></html>`)
	if got := webSniffCharset(raw); got != "gbk" {
		t.Fatalf("webSniffCharset = %q, want gbk", got)
	}
	if got := webSniffCharset([]byte(`<html><head></head></html>`)); got != "" {
		t.Fatalf("webSniffCharset = %q, want empty", got)
	}
}

func TestWebNormalizeCharset(t *testing.T) {
	tests := map[string]string{
		"gb2312":     "gbk",
		"GBK":        "gbk",
		"utf8":       "utf-8",
		"GB18030":    "gb18030",
		"latin1":     "iso-8859-1",
		"ascii":      "us-ascii",
		"shift_jis":  "",
		"   UTF-8  ": "utf-8",
	}
	for in, want := range tests {
		if got := webNormalizeCharset(in); got != want {
			t.Fatalf("webNormalizeCharset(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestWebTruncateRunes(t *testing.T) {
	text := "时空纪元"
	got, truncated := webTruncateRunes(text, 2)
	if got != "时空" || !truncated {
		t.Fatalf("got %q truncated=%v", got, truncated)
	}
	got, truncated = webTruncateRunes(text, 10)
	if got != text || truncated {
		t.Fatalf("got %q truncated=%v", got, truncated)
	}
}

func TestWebSearchNetwork(t *testing.T) {
	if os.Getenv("CADT_WEB_TEST") != "1" {
		t.Skip("设置 CADT_WEB_TEST=1 运行联网测试")
	}
	got, err := Search("Wails v2", 3)
	if err != nil {
		t.Fatalf("web search failed: %v", err)
	}
	results, ok := got["results"].([]map[string]string)
	if !ok || len(results) == 0 {
		t.Fatalf("no results: %+v", got)
	}
	for _, item := range results {
		if !strings.HasPrefix(item["url"], "http") || item["title"] == "" {
			t.Fatalf("bad result: %+v", item)
		}
	}
}

func TestWebFetchNetwork(t *testing.T) {
	if os.Getenv("CADT_WEB_TEST") != "1" {
		t.Skip("设置 CADT_WEB_TEST=1 运行联网测试")
	}
	got, err := Fetch("https://example.com/", 4000)
	if err != nil {
		t.Fatalf("web fetch failed: %v", err)
	}
	text, _ := got["text"].(string)
	title, _ := got["title"].(string)
	combined := strings.ToLower(text + " " + title)
	if !strings.Contains(combined, "example domain") && !strings.Contains(combined, "documentation examples") {
		t.Fatalf("unexpected text: %q title: %q", text, title)
	}
	if got["status"].(int) != 200 {
		t.Fatalf("status = %v", got["status"])
	}
}

func TestWebImageMime(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
	jpeg := []byte("\xff\xd8\xff\xe0\x00\x10JFIF\x00")
	gif := []byte("GIF89a\x01\x00\x01\x00")
	webp := []byte("RIFF\x24\x00\x00\x00WEBPVP8 ")
	bmp := []byte("BM\x36\x00\x00\x00")
	avif := []byte("\x00\x00\x00\x1cftypavif\x00\x00\x00\x00")
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>`)
	svgDecl := []byte("\xef\xbb\xbf<?xml version=\"1.0\"?>\n<!-- 注释 -->\n<svg />")
	html := []byte("<!DOCTYPE html><html><body>hi</body></html>")
	json := []byte(`{"ok":true}`)
	tests := []struct {
		name     string
		declared string
		body     []byte
		want     string
		wantErr  string
	}{
		{name: "png", declared: "image/png", body: png, want: "image/png"},
		{name: "魔数优先于声明", declared: "text/html", body: jpeg, want: "image/jpeg"},
		{name: "gif", declared: "", body: gif, want: "image/gif"},
		{name: "webp", declared: "", body: webp, want: "image/webp"},
		{name: "bmp", declared: "", body: bmp, want: "image/bmp"},
		{name: "avif 走 ftyp 品牌", declared: "image/avif", body: avif, want: "image/avif"},
		{name: "svg 无声明", declared: "", body: svg, want: "image/svg+xml"},
		{name: "svg 带 BOM 与 XML 声明", declared: "text/plain", body: svgDecl, want: "image/svg+xml"},
		{name: "谎报图片", declared: "image/jpeg", body: html, wantErr: "不是有效图片"},
		{name: "文本页面", declared: "text/html", body: html, wantErr: "不是图片"},
		{name: "json", declared: "application/json", body: json, wantErr: "不是图片"},
		{name: "空内容", declared: "image/png", body: nil, wantErr: "内容为空"},
	}
	for _, tt := range tests {
		got, err := webImageMime(tt.declared, tt.body)
		if tt.wantErr != "" {
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("%s: err = %v, want 含 %q", tt.name, err, tt.wantErr)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: 意外错误 %v", tt.name, err)
		}
		if got != tt.want {
			t.Fatalf("%s: got %q, want %q", tt.name, got, tt.want)
		}
	}
}

func TestWebLooksLikeSVG(t *testing.T) {
	cases := map[string]bool{
		`<svg/>`:                                   true,
		"  \n<SVG viewBox=\"0 0 1 1\"/>":           true,
		`<?xml version="1.0"?><svg/>`:              true,
		"<!-- c -->\n<svg/>":                       true,
		`<svg xmlns="http://www.w3.org/2000/svg">`: true,
		`<html><svg/></html>`:                      false,
		`{"svg":true}`:                             false,
		"":                                         false,
	}
	for input, want := range cases {
		if got := webLooksLikeSVG([]byte(input)); got != want {
			t.Fatalf("webLooksLikeSVG(%q) = %v, want %v", input, got, want)
		}
	}
}

func TestWebFetchImageNetwork(t *testing.T) {
	if os.Getenv("CADT_WEB_TEST") != "1" {
		t.Skip("设置 CADT_WEB_TEST=1 运行联网测试")
	}
	got, err := FetchImage("https://picsum.photos/64/64")
	if err != nil {
		t.Fatalf("fetch image failed: %v", err)
	}
	if ct, _ := got["contentType"].(string); !strings.HasPrefix(ct, "image/") {
		t.Fatalf("contentType = %v", got["contentType"])
	}
	if dataURL, _ := got["dataUrl"].(string); !strings.HasPrefix(dataURL, "data:image/") || !strings.Contains(dataURL, ";base64,") {
		t.Fatalf("dataUrl 前缀不对：%q", dataURL[:min(len(dataURL), 40)])
	}
	// 同一地址当网页抓应当报错并指向 read_image（文案是模型看见的唯一线索）
	_, err = Fetch("https://picsum.photos/64/64", 2000)
	if err == nil || !strings.Contains(err.Error(), "read_image") {
		t.Fatalf("Fetch 对图片地址应报错并提到 read_image，实际：%v", err)
	}
}

// ---------- 正文抽取管线（语义收窄 / 黑名单 / pre 保留 / Markdown 化） ----------

func TestWebExtractPreservesCodeIndent(t *testing.T) {
	page := `<html><body><p>示例：</p><pre><code>func main() {
    fmt.Println("hi")
}</code></pre><p>结束</p></body></html>`
	_, text, _ := webExtractHTML(page, "https://example.com/")
	if !strings.Contains(text, "    fmt.Println") {
		t.Fatalf("pre 缩进丢失：%q", text)
	}
	if !strings.Contains(text, "```") {
		t.Fatalf("pre 未转 fenced code：%q", text)
	}
	if strings.Contains(text, "<pre") || strings.Contains(text, "<code") {
		t.Fatalf("pre/code 标签残留：%q", text)
	}
	if !strings.Contains(text, "示例") || !strings.Contains(text, "结束") {
		t.Fatalf("正文丢失：%q", text)
	}
}

func TestWebDropNoiseBlocks(t *testing.T) {
	page := `<html><body>
<p>正文开始</p>
<div class="sidebar"><ul><li>侧栏链接</li></ul></div>
<div class="comments" id="comments">评论区内容</div>
<div class="ad-box">广告内容</div>
<div class="article-header">标题区域</div>
<p>正文结束</p>
</body></html>`
	_, text, _ := webExtractHTML(page, "https://example.com/")
	for _, noise := range []string{"侧栏链接", "评论区内容", "广告内容"} {
		if strings.Contains(text, noise) {
			t.Fatalf("噪声未删除 %q：%q", noise, text)
		}
	}
	for _, keep := range []string{"正文开始", "正文结束", "标题区域"} {
		if !strings.Contains(text, keep) {
			t.Fatalf("正文误删 %q：%q", keep, text)
		}
	}
}

func TestWebPickMainContentNarrows(t *testing.T) {
	long := strings.Repeat("这是文章正文内容。", 60)
	page := `<html><body><div class="menu">导航导航导航</div>` +
		`<article><p>` + long + `</p></article>` +
		`<div class="ads">广告广告广告</div></body></html>`
	_, text, _ := webExtractHTML(page, "https://example.com/")
	if !strings.Contains(text, "文章正文内容") {
		t.Fatalf("正文丢失：%q", text)
	}
	if strings.Contains(text, "导航导航") || strings.Contains(text, "广告广告") {
		t.Fatalf("容器外噪声未收窄排除：%q", text)
	}
}

func TestWebSmallPageNotNarrowed(t *testing.T) {
	page := `<html><body><article><p>短文摘要</p></article><p>后面的正文</p></body></html>`
	_, text, _ := webExtractHTML(page, "https://example.com/")
	// 全文不足 400 字不收窄：短页里 article 可能只是摘要块
	if !strings.Contains(text, "短文摘要") || !strings.Contains(text, "后面的正文") {
		t.Fatalf("短页不应收窄：%q", text)
	}
}

func TestWebMarkdownStructure(t *testing.T) {
	page := `<html><body><h2>安装步骤</h2><p>直接 <strong>安装</strong> 即可，<em>注意</em>版本。</p>` +
		`<ul><li>第一步</li><li>第二步</li></ul>` +
		`<table><tr><th>名称</th><th>值</th></tr><tr><td>mode</td><td>fast</td></tr></table>` +
		`<hr></body></html>`
	_, text, _ := webExtractHTML(page, "https://example.com/")
	for _, want := range []string{"## 安装步骤", "**安装**", "*注意*", "- 第一步", "- 第二步", "| 名称 | 值 |", "| mode | fast |"} {
		if !strings.Contains(text, want) {
			t.Fatalf("缺少 %q：%q", want, text)
		}
	}
}

func TestWebInlineAnchorsMarkdown(t *testing.T) {
	page := `<a href="/docs/intro.html">介绍</a> 与 <a href="javascript:void(0)">无效链接</a>` +
		` 与 <a href="https://other.com/x? a=1">外链</a> 与 <img src="/i.png" alt="架构图">`
	_, text, _ := webExtractHTML(page, "https://example.com/page.html")
	if !strings.Contains(text, "[介绍](https://example.com/docs/intro.html)") {
		t.Fatalf("相对链接未就地绝对化：%q", text)
	}
	if strings.Contains(text, "javascript:") {
		t.Fatalf("脚本链接未剥除：%q", text)
	}
	if !strings.Contains(text, "无效链接") {
		t.Fatalf("无 href 链接应保留文本：%q", text)
	}
	if !strings.Contains(text, "[外链](https://other.com/x?%20a=1)") {
		t.Fatalf("外链未就地化（空格应转义 %%20）：%q", text)
	}
	if !strings.Contains(text, "[图片: 架构图]") {
		t.Fatalf("img alt 未保留：%q", text)
	}
}

func TestWebLargeFormNotDropped(t *testing.T) {
	long := strings.Repeat("表单内包裹的正文内容。", 40)
	page := `<html><body><form id="mainform"><p>` + long + `</p></form></body></html>`
	_, text, _ := webExtractHTML(page, "https://example.com/")
	if !strings.Contains(text, "表单内包裹的正文内容") {
		t.Fatalf("大 form 包裹的正文被误删：%q", text)
	}
}

// TestWebRequestHonorsContext：ctx 必须真的贯穿到请求层（硬取消）。
// 已取消的 ctx 应立即失败，而不是照常发起一次真实网络请求。
func TestWebRequestHonorsContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := webRequest(ctx, "https://example.com/", 1024, "*/*")
	if err == nil {
		t.Fatal("已取消的 ctx 不应完成请求")
	}
	// 错误来自 ctx（预检的 DNS 也会被同一条 ctx 打断），不是「参数非法」这类前置拒绝。
	if !errors.Is(err, context.Canceled) && !strings.Contains(err.Error(), "context") {
		t.Fatalf("错误应体现 ctx 取消：%v", err)
	}
}

// ---------- 搜索相关性校验与出口路线回退 ----------

func TestWebSearchTerms(t *testing.T) {
	cases := []struct {
		name   string
		query  string
		want   []string
		absent []string
	}{
		{
			name:   "域名拆开且去掉后缀停用词",
			query:  "keyruo.com API 中转 Codex OpenCode 客户端限制",
			want:   []string{"keyruo", "api", "codex", "opencode", "中转", "客户", "户端", "端限", "限制"},
			absent: []string{"com", "com API"},
		},
		{
			name:  "中英混合与短词",
			query: "Wails v3 教程",
			want:  []string{"wails", "v3", "教程"},
		},
		{
			name:  "单字中文",
			query: "猫",
			want:  []string{"猫"},
		},
		{
			name:  "纯空白",
			query: "   ",
			want:  nil,
		},
		{
			name:  "全是停用词",
			query: "the and for",
			want:  nil,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := webSearchTerms(tc.query)
			set := map[string]bool{}
			for _, term := range got {
				set[term] = true
			}
			for _, want := range tc.want {
				if !set[want] {
					t.Fatalf("webSearchTerms(%q) = %v，缺少 %q", tc.query, got, want)
				}
			}
			for _, absent := range tc.absent {
				if set[absent] {
					t.Fatalf("webSearchTerms(%q) = %v，不应包含 %q", tc.query, got, absent)
				}
			}
		})
	}
}

func TestWebSearchResultsRelevant(t *testing.T) {
	terms := webSearchTerms("keyruo.com API 中转 Codex OpenCode 客户端限制")
	polluted := []map[string]string{
		{
			"title":   "暨南大学读研是什么体验？ - 知乎",
			"url":     "https://www.zhihu.com/question/330736079",
			"snippet": "南校的宿舍一绝，独立卫浴，独立阳台，配备空调，上床下桌。",
		},
		{
			"title":   "暨南大学会计学学硕难考吗？ - 知乎",
			"url":     "https://www.zhihu.com/question/285001274",
			"snippet": "本人普通二本，18届现在7月才确定要考研究生。",
		},
	}
	if webSearchResultsRelevant(terms, polluted) {
		t.Fatal("整批结果与查询词零交集应判为不相关（缓存污染）")
	}
	relevant := []map[string]string{
		{
			"title":   "Home - KEY RUO",
			"url":     "https://api.keyruo.com/",
			"snippet": "One-Click Access Get a single API key to call all connected AI models.",
		},
	}
	if !webSearchResultsRelevant(terms, relevant) {
		t.Fatal("命中查询词的结果应判为相关")
	}
	// 只有个别条目偶然撞上一个词（缓存污染里常见的「Codex」撞车）不算相关
	partial := []map[string]string{
		{"title": "Codex 认证助手 - GitHub", "url": "https://github.com/x/codex-auth-helper", "snippet": "登录助手"},
		{"title": "想开通 ChatGPT 会员，怎么买比较便宜？ - 知乎", "url": "https://www.zhihu.com/question/1", "snippet": "求推荐"},
		{"title": "Windows 11 帮助", "url": "https://support.microsoft.com/1", "snippet": "系统设置"},
	}
	if webSearchResultsRelevant(terms, partial) {
		t.Fatal("少数结果只撞上一个词元应判为不相关")
	}
	// 整批只撞上同一个词元（如「北京天气」撞上「北京市」）同样不算相关
	oneTerm := webSearchTerms("北京天气")
	beijingOnly := make([]map[string]string, 0, 4)
	for i := 0; i < 4; i++ {
		beijingOnly = append(beijingOnly, map[string]string{
			"title":   "北京市 - 维基百科",
			"url":     "https://zh.wikipedia.org/wiki/北京市",
			"snippet": "北京市是中华人民共和国首都。",
		})
	}
	if webSearchResultsRelevant(oneTerm, beijingOnly) {
		t.Fatal("整批只命中一个词元应判为不相关")
	}
	if !webSearchResultsRelevant([]string{"猫"}, []map[string]string{{"title": "猫 - 维基百科", "url": "https://zh.wikipedia.org/wiki/猫", "snippet": "猫是哺乳动物"}}) {
		t.Fatal("单词查询命中单个词元即算相关")
	}
	if !webSearchResultsRelevant(terms, nil) {
		t.Fatal("空结果不算污染（应判相关，交由上层返回空列表）")
	}
	if !webSearchResultsRelevant(nil, polluted) {
		t.Fatal("查询词没有可用词元时不做判定")
	}
}

func TestWebSearchRunFallsBackOnPollutedResults(t *testing.T) {
	polluted := []map[string]string{{
		"title":   "暨南大学读研是什么体验？ - 知乎",
		"url":     "https://www.zhihu.com/question/330736079",
		"snippet": "南校的宿舍一绝。",
	}}
	relevant := []map[string]string{{
		"title":   "Home - KEY RUO",
		"url":     "https://api.keyruo.com/",
		"snippet": "One-Click Access Get a single API key.",
	}}
	okResp := &webResponse{FinalURL: "https://cn.bing.com/search?q=keyruo.com", Status: 200}
	errResp := errors.New("dial failed")

	t.Run("代理污染则换直连", func(t *testing.T) {
		var tried []webRoute
		got, _, err := webSearchRun(context.Background(), "keyruo.com API 中转",
			[]webRoute{webRouteSystem, webRouteDirect},
			func(route webRoute, _ string) (*webResponse, []map[string]string, error) {
				tried = append(tried, route)
				if route == webRouteSystem {
					return okResp, polluted, nil
				}
				return okResp, relevant, nil
			}, time.Now())
		if err != nil {
			t.Fatalf("意外错误：%v", err)
		}
		if len(tried) != 2 || tried[0] != webRouteSystem || tried[1] != webRouteDirect {
			t.Fatalf("尝试路线 = %v，应先系统代理再直连", tried)
		}
		if got["query"] != "keyruo.com API 中转" {
			t.Fatalf("query = %v", got["query"])
		}
		results, _ := got["results"].([]map[string]string)
		if len(results) != 1 || results[0]["url"] != "https://api.keyruo.com/" {
			t.Fatalf("results = %+v", got["results"])
		}
	})

	t.Run("全部路线都污染则报错而非返回垃圾", func(t *testing.T) {
		_, _, err := webSearchRun(context.Background(), "keyruo.com API 中转",
			[]webRoute{webRouteSystem, webRouteDirect},
			func(route webRoute, _ string) (*webResponse, []map[string]string, error) {
				return okResp, polluted, nil
			}, time.Now())
		if err == nil || !strings.Contains(err.Error(), "与搜索词无关") {
			t.Fatalf("err = %v，应报结果无关", err)
		}
	})

	t.Run("代理请求失败则换直连", func(t *testing.T) {
		var tried []webRoute
		got, _, err := webSearchRun(context.Background(), "keyruo.com API 中转",
			[]webRoute{webRouteSystem, webRouteDirect},
			func(route webRoute, _ string) (*webResponse, []map[string]string, error) {
				tried = append(tried, route)
				if route == webRouteSystem {
					return nil, nil, errResp
				}
				return okResp, relevant, nil
			}, time.Now())
		if err != nil || len(tried) != 2 {
			t.Fatalf("err = %v tried = %v", err, tried)
		}
		if results, _ := got["results"].([]map[string]string); len(results) != 1 {
			t.Fatalf("results = %+v", got["results"])
		}
	})

	t.Run("全部路线失败返回首个错误", func(t *testing.T) {
		_, _, err := webSearchRun(context.Background(), "keyruo.com API 中转",
			[]webRoute{webRouteSystem, webRouteDirect},
			func(route webRoute, _ string) (*webResponse, []map[string]string, error) {
				return nil, nil, errResp
			}, time.Now())
		if !errors.Is(err, errResp) {
			t.Fatalf("err = %v，应返回首个错误", err)
		}
	})

	t.Run("空结果不算污染", func(t *testing.T) {
		calls := 0
		got, _, err := webSearchRun(context.Background(), "keyruo.com API 中转",
			[]webRoute{webRouteSystem, webRouteDirect},
			func(route webRoute, _ string) (*webResponse, []map[string]string, error) {
				calls++
				return okResp, nil, nil
			}, time.Now())
		if err != nil || calls != 1 {
			t.Fatalf("err = %v calls = %d", err, calls)
		}
		if results, _ := got["results"].([]map[string]string); len(results) != 0 {
			t.Fatalf("results = %+v", got["results"])
		}
	})

	t.Run("ctx 已取消直接返回取消", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, _, err := webSearchRun(ctx, "keyruo.com",
			[]webRoute{webRouteSystem, webRouteDirect},
			func(route webRoute, _ string) (*webResponse, []map[string]string, error) {
				t.Fatal("ctx 已取消时不应再发起尝试")
				return nil, nil, nil
			}, time.Now())
		if err == nil || !strings.Contains(err.Error(), "取消") {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestWebSearchShortQuery(t *testing.T) {
	for _, tt := range []struct{ query, want string }{
		{"史铁生 我与地坛 七节 结构 每节内容 全文解析", "史铁生 我与地坛"},
		{`"我与地坛" "宇宙以其不息的欲望将一个歌舞炼为永恒" 第七节 原文`, `"我与地坛"`},
		{"我与地坛 史铁生 散文 赏析", "我与地坛 史铁生"},
		{"我与地坛 史铁生", ""},
		{"我与地坛 史铁生 site:edu.cn", ""},
		{"我与地坛 史铁生 -百科", ""},
		{"我 与 地坛", ""},
		{`"我与 地坛" 赏析`, ""},
		{"Go RSS 搜索 结果", ""},
	} {
		if got := webSearchShortQuery(tt.query); got != tt.want {
			t.Errorf("%q 得到 %q，期望 %q", tt.query, got, tt.want)
		}
	}
}

func TestWebSearchShortFallback(t *testing.T) {
	const query, short = "我与地坛 史铁生 散文 赏析", "我与地坛 史铁生"
	miss := []map[string]string{{"title": "我（汉语汉字）"}, {"title": "我的世界"}}
	hit := []map[string]string{{"title": "史铁生《我与地坛》原文"}}
	for _, tt := range []struct {
		name                 string
		proxy, direct, retry []map[string]string
		wantCalls            int
		wantQuery            string
	}{
		{"代理命中不补搜", hit, miss, nil, 1, query},
		{"代理无关后直连原词优先于短词", miss, hit, nil, 2, query},
		{"原词均无关后直连补搜", miss, miss, hit, 3, short},
		{"补搜只命中被删的词不采纳", miss, miss, []map[string]string{{"title": "散文赏析"}}, 3, ""},
		{"补搜为空不冒充成功", miss, miss, nil, 3, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			calls := 0
			got, _, err := webSearchRun(context.Background(), query, []webRoute{webRouteSystem, webRouteDirect}, func(route webRoute, text string) (*webResponse, []map[string]string, error) {
				calls++
				if calls > 3 || route != []webRoute{webRouteSystem, webRouteDirect, webRouteDirect}[calls-1] || text != []string{query, query, short}[calls-1] {
					t.Fatalf("第 %d 次尝试异常：%v %q", calls, route, text)
				}
				return &webResponse{}, [][]map[string]string{tt.proxy, tt.direct, tt.retry}[calls-1], nil
			}, time.Now())
			if calls != tt.wantCalls || (err != nil) != (tt.wantQuery == "") {
				t.Fatalf("calls=%d err=%v", calls, err)
			}
			if err == nil && (got["query"] != query || got["searchedQuery"] != tt.wantQuery) {
				t.Fatalf("查询词记录不符：%v", got)
			}
		})
	}
}

func TestWebSearchDirectOnly(t *testing.T) {
	const query = "我与地坛 史铁生 散文 赏析"
	dialErr := errors.New("直连失败")
	for _, tt := range []struct {
		name    string
		failure error
		calls   int
	}{
		{"直连失败立即返回", dialErr, 1},
		{"原词跑题只直连补搜", nil, 2},
	} {
		t.Run(tt.name, func(t *testing.T) {
			calls := 0
			attempt := func(route webRoute, text string) (*webResponse, []map[string]string, error) {
				calls++
				if route != webRouteDirect {
					t.Fatal("关闭后不得使用系统代理")
				}
				if tt.failure != nil {
					return nil, nil, tt.failure
				}
				if text == query {
					return &webResponse{}, []map[string]string{{"title": "我的世界"}}, nil
				}
				return &webResponse{}, []map[string]string{{"title": "史铁生《我与地坛》"}}, nil
			}
			_, _, err := webSearchRun(context.Background(), query, webSearchRoutes(false), attempt, time.Now())
			if calls != tt.calls || !errors.Is(err, tt.failure) {
				t.Fatalf("calls=%d err=%v", calls, err)
			}
		})
	}
}

func TestWebSearchRoutes(t *testing.T) {
	routes := webSearchRoutes(false)
	if len(routes) != 1 || routes[0] != webRouteDirect {
		t.Fatalf("关闭时只能直连：%v", routes)
	}
	routes = webSearchRoutes(true)
	if aitransport.SystemProxy() == nil {
		if len(routes) != 1 || routes[0] != webRouteDirect {
			t.Fatalf("未配置代理时应只走一条直连路线：%v", routes)
		}
		return
	}
	if len(routes) != 2 || routes[0] != webRouteSystem || routes[1] != webRouteDirect {
		t.Fatalf("打开「走系统代理」应代理优先：%v", routes)
	}
}
