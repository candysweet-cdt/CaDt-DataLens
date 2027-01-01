// Package webtools：联网工具引擎——Bing RSS 搜索 + 公开网页抓取（转纯文本与链接），
// 只允许 http/https 公网地址，不执行页面脚本。
package webtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"datalens/internal/aitransport"
	"datalens/internal/chardec"
	"datalens/internal/netguard"
)

const (
	webSearchDefaultResults = 8
	webSearchMaxResults     = 10
	webSearchMaxQueryRunes  = 500
	webSearchMaxBytes       = 1 << 20
	webFetchDefaultChars    = 12000
	webFetchMaxChars        = 60000
	webFetchMaxBytes        = 4 << 20
	// 图片单独一档上限：网页 4 MB 是按文本估的，常见照片 3–8 MB 会被误判成「截断」。
	webImageMaxBytes  = 16 << 20
	webRequestTimeout = 25 * time.Second
	// webRequestMaxTimeout 是 http.Client 的总超时兜底：实际时长由调用方 ctx 决定
	// （能力槽超时 / 25 秒默认）。这里只防「传了没有 deadline 的 ctx」时无限挂住。
	webRequestMaxTimeout = 10 * time.Minute
	webMaxRedirects      = 6
	webMaxLinks          = 40
	webUserAgent         = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

var (
	webReComment    = regexp.MustCompile(`(?s)<!--.*?-->`)
	webReDropBlocks = []*regexp.Regexp{
		regexp.MustCompile(`(?is)<script\b[^>]*>.*?</script\s*>`),
		regexp.MustCompile(`(?is)<style\b[^>]*>.*?</style\s*>`),
		regexp.MustCompile(`(?is)<noscript\b[^>]*>.*?</noscript\s*>`),
		regexp.MustCompile(`(?is)<template\b[^>]*>.*?</template\s*>`),
		regexp.MustCompile(`(?is)<svg\b[^>]*>.*?</svg\s*>`),
		regexp.MustCompile(`(?is)<head\b[^>]*>.*?</head\s*>`),
		regexp.MustCompile(`(?is)<nav\b[^>]*>.*?</nav\s*>`),
		regexp.MustCompile(`(?is)<aside\b[^>]*>.*?</aside\s*>`),
		regexp.MustCompile(`(?is)<footer\b[^>]*>.*?</footer\s*>`),
		regexp.MustCompile(`(?is)<iframe\b[^>]*>.*?</iframe\s*>`),
		regexp.MustCompile(`(?is)<object\b[^>]*>.*?</object\s*>`),
		regexp.MustCompile(`(?is)<canvas\b[^>]*>.*?</canvas\s*>`),
	}
	webReBr           = regexp.MustCompile(`(?is)<br\s*/?>`)
	webReBlockClose   = regexp.MustCompile(`(?is)</(p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre|table|ul|ol)\s*>`)
	webReCellClose    = regexp.MustCompile(`(?is)</t[dh]\s*>`)
	webReLiOpen       = regexp.MustCompile(`(?is)<li\b[^>]*>`)
	webReTrOpen       = regexp.MustCompile(`(?is)<tr\b[^>]*>`)
	webReHeadOpen     = regexp.MustCompile(`(?is)<h[1-6]\b[^>]*>`)
	webReTag          = regexp.MustCompile(`(?s)<[^>]+>`)
	webReTitle        = regexp.MustCompile(`(?is)<title\b[^>]*>(.*?)</title\s*>`)
	webReAnchor       = regexp.MustCompile(`(?is)<a\b[^>]*href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>(.*?)</a\s*>`)
	webReSpaces       = regexp.MustCompile(`[ \t\f\v\x{00a0}]+`)
	webReMetaChars    = regexp.MustCompile(`(?is)<meta\b[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)`)
	webReClassAttr    = regexp.MustCompile(`(?is)\bclass\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))|\bid\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))`)
	webReRoleMain     = regexp.MustCompile(`(?i)\brole\s*=\s*("main"|'main'|main\b)`)
	webReHOpen        = regexp.MustCompile(`(?is)<h([1-6])\b[^>]*>`)
	webReInlineBold   = regexp.MustCompile(`(?is)<(?:strong|b)\b[^>]*>([^<]*)</(?:strong|b)\s*>`)
	webReInlineItalic = regexp.MustCompile(`(?is)<(?:em|i)\b[^>]*>([^<]*)</(?:em|i)\s*>`)
	webReInlineCode   = regexp.MustCompile(`(?is)<code\b[^>]*>([^<]*)</code\s*>`)
	webRePreBlock     = regexp.MustCompile(`(?is)<pre\b[^>]*>(.*?)</pre\s*>`)
	webReImgTag       = regexp.MustCompile(`(?is)<img\b[^>]*>`)
	webReImgAlt       = regexp.MustCompile(`(?is)\balt\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))`)
	webReHrTag        = regexp.MustCompile(`(?is)<hr\b[^>]*>`)
	webReTrClose      = regexp.MustCompile(`(?is)</tr\s*>`)
	webReBlockCloseMD = regexp.MustCompile(`(?is)</(p|div|section|article|blockquote|li|h[1-6]|table|ul|ol|dl|dd|dt|thead|tbody|tfoot|figure|figcaption|address|pre|main|footer|header|nav|aside|form)\s*>`)
)

// 搜索体解析的重试参数：上游偶发空 body 才重试，重试一次足够。
const (
	webSearchBodyAttempts = 2
	webSearchRetryDelay   = 300 * time.Millisecond
)

// searchBodyRetryable 判断一次 RSS 解析失败是否值得重试：
// 空 body（Bing 偶发 200 空响应）或 EOF 视为上游抖动；HTML 错误页这类语法错误重试也没用。
func searchBodyRetryable(body []byte, err error) bool {
	if len(bytes.TrimSpace(body)) == 0 {
		return true
	}
	return errors.Is(err, io.EOF)
}

type webResponse struct {
	Body        []byte
	FinalURL    string
	Status      int
	ContentType string
	Truncated   bool
}

// Search 用 Bing RSS 搜索公开网页，返回标题、链接、摘要与日期。
// 无 ctx 版本沿用 25 秒默认预算；要按能力配超时用 SearchCtx。
func Search(query string, maxResults int) (map[string]interface{}, error) {
	return SearchCtx(context.Background(), query, maxResults)
}

// SearchCtx 同 Search，超时由 ctx 决定（无 deadline 时回落 webRequestTimeout）。
// 出口默认仅直连（见 SearchCtxPreferProxy）。
func SearchCtx(ctx context.Context, query string, maxResults int) (map[string]interface{}, error) {
	return SearchCtxPreferProxy(ctx, query, maxResults, false)
}

// SearchCtxPreferProxy 同 SearchCtx，preferSystemProxy 控制是否允许使用系统代理：
//   - false（默认）：仅直连，失败或结果无关时也不走系统代理；
//   - true：系统代理优先，直连兜底（「服务高级 · bing」的「走系统代理」开关打开时）。
//
// Bing RSS 经代理出口时结果语言跟着代理节点地区走（日本节点全给日语结果），
// 直连 302 到 cn.bing.com 后语言跟查询语言走，所以默认不走代理。
func SearchCtxPreferProxy(ctx context.Context, query string, maxResults int, preferSystemProxy bool) (map[string]interface{}, error) {
	started := time.Now()
	q := strings.TrimSpace(query)
	if q == "" {
		return nil, errors.New("搜索词为空")
	}
	if utf8.RuneCountInString(q) > webSearchMaxQueryRunes {
		return nil, fmt.Errorf("搜索词过长（最多 %d 字）", webSearchMaxQueryRunes)
	}
	n := maxResults
	if n <= 0 {
		n = webSearchDefaultResults
	}
	if n > webSearchMaxResults {
		n = webSearchMaxResults
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, webRequestTimeout)
		defer cancel()
	}
	result, _, err := webSearchRun(ctx, q, webSearchRoutes(preferSystemProxy), func(route webRoute, text string) (*webResponse, []map[string]string, error) {
		endpoint := "https://www.bing.com/search?format=rss&count=" + strconv.Itoa(n) + "&q=" + url.QueryEscape(text)
		return webSearchAttempt(ctx, route, endpoint, n)
	}, started)
	return result, err
}

// webRoute 联网请求的出口路线。
type webRoute int

const (
	// webRouteSystem 走系统代理（若配置了；未配置即直连）。
	webRouteSystem webRoute = iota
	// webRouteDirect 绕过系统代理直连。Bing RSS 经代理出口时：结果语言跟着代理节点地区走
	// （日本节点全给日语结果，setmkt / setlang / mkt / cc / qft 都压不住，还会撞上无关
	// 查询的缓存污染），直连会 302 到 cn.bing.com，结果语言跟着查询语言走，正常。
	webRouteDirect
)

// 关闭时不读取系统代理，也不将它列为失败后的备选路线。
func webSearchRoutes(preferSystemProxy bool) []webRoute {
	if preferSystemProxy && aitransport.SystemProxy() != nil {
		return []webRoute{webRouteSystem, webRouteDirect}
	}
	return []webRoute{webRouteDirect}
}

// 仅对空格分词的中文长查询取开头两个词；带引号的首个短语保持完整。
// 不切断词语，不改写含站点、排除项等检索语法的查询。
func webSearchShortQuery(query string) string {
	words := strings.Fields(query)
	if len(words) < 3 {
		return ""
	}
	for _, word := range words {
		text := word
		if len(word) > 2 && strings.HasPrefix(word, `"`) && strings.HasSuffix(word, `"`) {
			text = word[1 : len(word)-1]
		}
		for _, r := range text {
			if !unicode.Is(unicode.Han, r) {
				return ""
			}
		}
	}
	if strings.HasPrefix(words[0], `"`) {
		if utf8.RuneCountInString(words[0]) >= 5 {
			return words[0]
		}
		return ""
	}
	if utf8.RuneCountInString(words[0]) < 2 || utf8.RuneCountInString(words[1]) < 2 {
		return ""
	}
	return strings.Join(words[:2], " ")
}

// 先在所有出口尝试原词。直连有时只返回首字释义，才允许最后用短词直连补搜一次。
func webSearchRun(ctx context.Context, query string, routes []webRoute,
	attempt func(webRoute, string) (*webResponse, []map[string]string, error), started time.Time) (map[string]interface{}, webRoute, error) {
	terms := webSearchTerms(query)
	var firstErr error
	var polluted bool
	var short string
	for i := 0; i < len(routes) || (i == len(routes) && short != ""); i++ {
		route, text := webRouteDirect, short
		if i < len(routes) {
			route, text = routes[i], query
		}
		if ctx.Err() != nil {
			return nil, route, fmt.Errorf("搜索已取消：%w", ctx.Err())
		}
		resp, results, err := attempt(route, text)
		if err != nil {
			if ctx.Err() != nil {
				return nil, route, fmt.Errorf("搜索已取消：%w", ctx.Err())
			}
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if len(results) == 0 && short != "" {
			continue
		}
		if !webSearchResultsRelevant(terms, results) || (text != query && !webSearchResultsRelevant(webSearchTerms(text), results)) {
			polluted = true
			if route == webRouteDirect && text == query {
				short = webSearchShortQuery(query)
			}
			continue
		}
		return map[string]interface{}{
			"query":         query,
			"searchedQuery": text,
			"engine":        "bing",
			"endpoint":      resp.FinalURL,
			"results":       results,
			"elapsedMs":     time.Since(started).Milliseconds(),
		}, route, nil
	}
	if polluted {
		return nil, 0, errors.New("Bing 返回的结果与搜索词无关，已丢弃；请只搜核心词或改用其他搜索来源")
	}
	if firstErr != nil {
		return nil, 0, firstErr
	}
	return nil, 0, fmt.Errorf("搜索已取消：%w", ctx.Err())
}

// webSearchAttempt 在一条出口路线上执行一次搜索（含空 body 重试）。
func webSearchAttempt(ctx context.Context, route webRoute, endpoint string, n int) (*webResponse, []map[string]string, error) {
	// Bing RSS 上游会偶发「HTTP 200 + 空 body」（实测三次里两次），xml.Unmarshal 直接报 EOF。
	// 这类抖动重试一次即可，不必把失败甩给模型；空两次基本是真故障，此时如实报错。
	var resp *webResponse
	var err error
	var results []map[string]string
	var parseErr error
	for attempt := 0; attempt < webSearchBodyAttempts; attempt++ {
		if attempt > 0 {
			// 重试与首试共享同一个 ctx 预算：等待阶段也要能被取消打断。
			select {
			case <-ctx.Done():
				return nil, nil, fmt.Errorf("搜索已取消：%w", ctx.Err())
			case <-time.After(webSearchRetryDelay):
			}
		}
		resp, err = webRequestVia(ctx, route, endpoint, webSearchMaxBytes, "application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.5")
		if err != nil {
			return nil, nil, err
		}
		if resp.Status < 200 || resp.Status >= 300 {
			return nil, nil, fmt.Errorf("搜索服务返回 HTTP %d", resp.Status)
		}
		results, parseErr = webParseBingRSS(resp.Body, n)
		if parseErr == nil || !searchBodyRetryable(resp.Body, parseErr) {
			break
		}
	}
	if parseErr != nil {
		return nil, nil, fmt.Errorf("搜索结果解析失败（已重试 %d 次）：%w", webSearchBodyAttempts, parseErr)
	}
	return resp, results, nil
}

// webSearchStopTerms 查询词里过于常见、不能说明结果相关的词元（域名后缀、协议词等），
// 避免「com」之类让任何 .com 链接都被判为相关。
var webSearchStopTerms = map[string]bool{
	"com": true, "net": true, "org": true, "cn": true, "io": true, "gov": true, "edu": true,
	"www": true, "http": true, "https": true, "html": true,
	"the": true, "and": true, "for": true, "with": true, "from": true, "that": true, "this": true,
}

// webSearchTerms 抽取用于相关性判定的词元：ASCII 字母数字词（长度 ≥2，去掉停用词，
// 域名按分隔符拆开）+ 连续 CJK 片段（单字取本身，多字取相邻二元组）。
func webSearchTerms(query string) []string {
	q := strings.ToLower(query)
	seen := map[string]bool{}
	var out []string
	add := func(term string) {
		if term == "" || seen[term] || webSearchStopTerms[term] {
			return
		}
		seen[term] = true
		out = append(out, term)
	}
	var ascii, han []rune
	flushASCII := func() {
		if len(ascii) >= 2 {
			add(string(ascii))
		}
		ascii = ascii[:0]
	}
	flushHan := func() {
		switch {
		case len(han) == 1:
			add(string(han))
		case len(han) >= 2:
			for i := 0; i+1 < len(han); i++ {
				add(string(han[i : i+2]))
			}
		}
		han = han[:0]
	}
	for _, r := range q {
		switch {
		case r >= 'a' && r <= 'z' || r >= '0' && r <= '9':
			flushHan()
			ascii = append(ascii, r)
		case unicode.Is(unicode.Han, r):
			flushASCII()
			han = append(han, r)
		default:
			flushASCII()
			flushHan()
		}
	}
	flushASCII()
	flushHan()
	return out
}

// webSearchResultsRelevant 判断一批结果是否真的与查询词相关。
// 正常结果多数会复述查询词（实测 10 条里 9–10 条命中），且会命中至少两个词元
// （单词查询除外）；缓存污染的结果要么整批零命中，要么只有个别条目偶然撞上一个词
// （如查询里的 codex 撞上另一批无关的 codex 结果），或整批只撞上其中一个词元。
// 判据：命中结果数 ≥ 一半，且命中的不同词元数 ≥ min(2, 词元总数)。
func webSearchResultsRelevant(terms []string, results []map[string]string) bool {
	if len(terms) == 0 || len(results) == 0 {
		return true
	}
	hitResults := 0
	matched := map[string]bool{}
	for _, item := range results {
		hay := strings.ToLower(item["title"] + " " + item["snippet"] + " " + item["url"])
		hit := false
		for _, term := range terms {
			if strings.Contains(hay, term) {
				hit = true
				matched[term] = true
			}
		}
		if hit {
			hitResults++
		}
	}
	if hitResults*2 < len(results) {
		return false
	}
	need := 2
	if len(terms) < need {
		need = len(terms)
	}
	return len(matched) >= need
}

// Fetch 抓取一个公开网页并返回标题、正文纯文本与页面链接。
// 无 ctx 版本沿用 25 秒默认预算；要按能力配超时用 FetchCtx。
func Fetch(rawURL string, maxChars int) (map[string]interface{}, error) {
	return FetchCtx(context.Background(), rawURL, maxChars)
}

// FetchCtx 同 Fetch，超时由 ctx 决定（无 deadline 时回落 webRequestTimeout）。
func FetchCtx(ctx context.Context, rawURL string, maxChars int) (map[string]interface{}, error) {
	started := time.Now()
	limit := maxChars
	if limit <= 0 {
		limit = webFetchDefaultChars
	}
	if limit > webFetchMaxChars {
		limit = webFetchMaxChars
	}
	resp, err := webRequest(ctx, rawURL, webFetchMaxBytes, "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,text/plain;q=0.7,*/*;q=0.5")
	if err != nil {
		return nil, err
	}
	if resp.Status < 200 || resp.Status >= 400 {
		return nil, fmt.Errorf("抓取失败：HTTP %d", resp.Status)
	}
	contentType := resp.ContentType
	mediaType, params, parseErr := mime.ParseMediaType(contentType)
	if parseErr != nil || mediaType == "" || mediaType == "application/octet-stream" {
		mediaType, params, _ = mime.ParseMediaType(http.DetectContentType(resp.Body))
	}
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	isText := strings.HasPrefix(mediaType, "text/") ||
		strings.Contains(mediaType, "json") ||
		strings.Contains(mediaType, "xml") ||
		mediaType == "application/javascript" ||
		mediaType == "application/x-javascript"
	if !isText {
		if strings.HasPrefix(mediaType, "image/") {
			return nil, fmt.Errorf("该地址是图片（%s）。要看画面请用 read_image 并把这个 URL 作为 path 传入；"+
				"只需确认链接可访问可忽略本结果", mediaType)
		}
		return nil, fmt.Errorf("该地址返回 %s，web_fetch 只支持 HTML / 文本 / JSON / XML", mediaType)
	}
	charset := webNormalizeCharset(params["charset"])
	if charset == "" {
		charset = webSniffCharset(resp.Body)
	}
	body, usedEnc, decodeErr := chardec.DecodeBytes(resp.Body, charset)
	if decodeErr != nil || body == "" {
		body = string(resp.Body)
		usedEnc = "utf-8"
	}
	title := ""
	text := body
	links := []map[string]string{}
	if strings.Contains(mediaType, "html") {
		title, text, links = webExtractHTML(body, resp.FinalURL)
	} else {
		text = strings.ReplaceAll(text, "\r\n", "\n")
		text = strings.ReplaceAll(text, "\r", "\n")
		text = strings.TrimSpace(text)
		if pu, parseErr := url.Parse(resp.FinalURL); parseErr == nil {
			title = path.Base(pu.Path)
			if title == "." || title == "/" {
				title = ""
			}
		}
	}
	text, textTruncated := webTruncateRunes(text, limit)
	title = webTruncateRunesOnly(webCleanInline(title), 200)
	return map[string]interface{}{
		"url":         rawURL,
		"finalUrl":    resp.FinalURL,
		"status":      resp.Status,
		"contentType": mediaType,
		"charset":     usedEnc,
		"title":       title,
		"text":        text,
		"links":       links,
		"truncated":   resp.Truncated || textTruncated,
		"bytes":       len(resp.Body),
		"elapsedMs":   time.Since(started).Milliseconds(),
	}, nil
}

// FetchImage 抓取一张公网图片并转成 data URL——AI 的 read_image 用它看网图。
// 与 Fetch 共用同一套 URL 校验（仅公网 http/https、逐跳校验重定向、超时与体积上限），
// 区别只在于按图片处理：更大的体积上限、只信魔数、不做正文抽取。
func FetchImage(rawURL string) (map[string]interface{}, error) {
	return FetchImageCtx(context.Background(), rawURL)
}

// FetchImageCtx 同 FetchImage，超时由 ctx 决定（无 deadline 时回落 webRequestTimeout）。
func FetchImageCtx(ctx context.Context, rawURL string) (map[string]interface{}, error) {
	started := time.Now()
	resp, err := webRequest(ctx, rawURL, webImageMaxBytes,
		"image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp,image/svg+xml;q=0.9,image/*;q=0.8,*/*;q=0.5")
	if err != nil {
		return nil, err
	}
	if resp.Status < 200 || resp.Status >= 300 {
		return nil, fmt.Errorf("抓取失败：HTTP %d", resp.Status)
	}
	if resp.Truncated {
		return nil, fmt.Errorf("图片超过 %d MB，无法读取", webImageMaxBytes>>20)
	}
	declared, _, _ := mime.ParseMediaType(resp.ContentType)
	declared = strings.ToLower(strings.TrimSpace(declared))
	mediaType, err := webImageMime(declared, resp.Body)
	if err != nil {
		return nil, err
	}
	name := ""
	if pu, parseErr := url.Parse(resp.FinalURL); parseErr == nil {
		name = path.Base(pu.Path)
		// 只有带扩展名的末段才像文件名（picsum.photos/640/360 这种末段是尺寸，别当名字）
		if name == "." || name == "/" || !strings.Contains(name, ".") {
			name = ""
		}
	}
	return map[string]interface{}{
		"url":         rawURL,
		"finalUrl":    resp.FinalURL,
		"status":      resp.Status,
		"contentType": mediaType,
		"name":        name,
		"bytes":       len(resp.Body),
		"dataUrl":     "data:" + mediaType + ";base64," + base64.StdEncoding.EncodeToString(resp.Body),
		"elapsedMs":   time.Since(started).Milliseconds(),
	}, nil
}

// webImageMime 判定抓回来的字节到底是不是图片：只信魔数（Content-Type 由站点随便写），
// SVG 例外——它按文本传，靠开头标记识别；AVIF 的容器魔数 DetectContentType 不认，单独看一眼。
// 声明的类型只用于把错误话说清楚。
func webImageMime(declared string, body []byte) (string, error) {
	if len(body) == 0 {
		return "", errors.New("图片内容为空")
	}
	sniffed, _, _ := mime.ParseMediaType(http.DetectContentType(body))
	sniffed = strings.ToLower(strings.TrimSpace(sniffed))
	if strings.HasPrefix(sniffed, "image/") {
		return sniffed, nil
	}
	if webLooksLikeSVG(body) {
		return "image/svg+xml", nil
	}
	if declared == "image/avif" && webHasAVIFBrand(body) {
		return "image/avif", nil
	}
	if strings.HasPrefix(declared, "image/") {
		return "", fmt.Errorf("该地址声明是 %s，但返回的内容不是有效图片", declared)
	}
	if declared == "" {
		declared = sniffed
	}
	return "", fmt.Errorf("该地址返回 %s，不是图片（文本页面请用 web_fetch）", declared)
}

// webLooksLikeSVG 看开头是不是 <svg（容忍 BOM、XML 声明与前导注释）。
func webLooksLikeSVG(body []byte) bool {
	head := body
	if len(head) > 4096 {
		head = head[:4096]
	}
	s := strings.ToLower(strings.TrimPrefix(string(head), "\ufeff"))
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "<?xml") {
		idx := strings.Index(s, "?>")
		if idx < 0 {
			return false
		}
		s = strings.TrimSpace(s[idx+2:])
	}
	for strings.HasPrefix(s, "<!--") {
		idx := strings.Index(s, "-->")
		if idx < 0 {
			return false
		}
		s = strings.TrimSpace(s[idx+3:])
	}
	return strings.HasPrefix(s, "<svg")
}

// webHasAVIFBrand 判 ISO-BMFF 的 ftyp 里是不是 avif / avis 品牌。
func webHasAVIFBrand(body []byte) bool {
	if len(body) < 12 || string(body[4:8]) != "ftyp" {
		return false
	}
	brand := string(body[8:12])
	return brand == "avif" || brand == "avis"
}

// webClient 构造抓取用客户端。route 决定是否走系统代理（webRouteDirect 显式直连）。
//
// SSRF 防护分两层：webValidateURL 做连接前预检（解析并校验每个 IP），
// 以及拨号阶段的 netguard.Control——后者拿的是**实际要连的 IP**，能封住
// DNS 重绑定（预检返回公网、连接时返回 127.0.0.1）。走代理时不挂 Control：
// 那时拨号目标是代理本身（常在本机/内网），挂了会把正常代理请求一起拒掉。
func webClient(route webRoute) *http.Client {
	var proxy func(*http.Request) (*url.URL, error)
	if route == webRouteSystem {
		proxy = aitransport.SystemProxy()
	}
	transport := &http.Transport{
		Proxy:                 proxy,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		IdleConnTimeout:       30 * time.Second,
	}
	if proxy == nil {
		transport.DialContext = netguard.Dialer().DialContext
	}
	return &http.Client{
		// 兜底上限（10 分钟）：实际时长由每个请求的 ctx 决定，见 webRequest。
		Timeout:   webRequestMaxTimeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= webMaxRedirects {
				return errors.New("重定向次数过多")
			}
			if _, err := webValidateURL(req.Context(), req.URL.String()); err != nil {
				return err
			}
			return nil
		},
	}
}

// webRequest 发一次 GET 并读完响应体（走系统代理路线）。
//
// 超时口径：**由调用方 ctx 决定**（能力槽超时 / 25 秒默认）。ctx 没有 deadline 时
// 这里补上 webRequestTimeout，保证任何调用路径都不会无限挂住；client 自己的
// 10 分钟总超时只作最后兜底。body 读取与 ctx 绑定，到期即中断（硬取消）。
func webRequest(ctx context.Context, rawURL string, maxBytes int64, accept string) (*webResponse, error) {
	return webRequestVia(ctx, webRouteSystem, rawURL, maxBytes, accept)
}

// webRequestVia 同 webRequest，可指定出口路线（搜索回退直连用）。
func webRequestVia(ctx context.Context, route webRoute, rawURL string, maxBytes int64, accept string) (*webResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, webRequestTimeout)
		defer cancel()
	}
	u, err := webValidateURL(ctx, rawURL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("请求创建失败：%w", err)
	}
	req.Header.Set("User-Agent", webUserAgent)
	req.Header.Set("Accept", accept)
	req.Header.Set("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
	resp, err := webClient(route).Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求失败：%w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("读取响应失败：%w", err)
	}
	truncated := int64(len(body)) > maxBytes
	if truncated {
		body = body[:maxBytes]
	}
	finalURL := u.String()
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL = resp.Request.URL.String()
	}
	return &webResponse{
		Body:        body,
		FinalURL:    finalURL,
		Status:      resp.StatusCode,
		ContentType: resp.Header.Get("Content-Type"),
		Truncated:   truncated,
	}, nil
}

// webValidateURL 是联网工具的公网预检：判定逻辑已下沉到 netguard（与隐藏浏览器共用同一份，
// 见 docs/finished-plans/ai-hidden-webview.md §3.2），这里只留一个包内名字。
func webValidateURL(ctx context.Context, raw string) (*url.URL, error) {
	return netguard.ValidatePublicURL(ctx, raw)
}

func webParseBingRSS(raw []byte, limit int) ([]map[string]string, error) {
	var feed struct {
		Channel struct {
			Items []struct {
				Title       string `xml:"title"`
				Link        string `xml:"link"`
				Description string `xml:"description"`
				PubDate     string `xml:"pubDate"`
			} `xml:"item"`
		} `xml:"channel"`
	}
	if err := xml.Unmarshal(raw, &feed); err != nil {
		return nil, err
	}
	results := make([]map[string]string, 0, len(feed.Channel.Items))
	for _, item := range feed.Channel.Items {
		link := strings.TrimSpace(item.Link)
		if !strings.HasPrefix(link, "http://") && !strings.HasPrefix(link, "https://") {
			continue
		}
		snippet := webCleanInline(webStripHTMLBlocks(item.Description))
		snippet = strings.Join(strings.Fields(snippet), " ")
		snippet = webTruncateRunesOnly(snippet, 320)
		results = append(results, map[string]string{
			"title":     webTruncateRunesOnly(webCleanInline(item.Title), 200),
			"url":       link,
			"snippet":   snippet,
			"published": webCleanInline(item.PubDate),
		})
		if len(results) >= limit {
			break
		}
	}
	return results, nil
}

func webExtractHTML(page, pageURL string) (string, string, []map[string]string) {
	title := ""
	if m := webReTitle.FindStringSubmatch(page); len(m) > 1 {
		title = webCleanInline(m[1])
	}
	links := webExtractLinks(page, pageURL)
	return title, webMainToMarkdown(page, pageURL), links
}

// ---------- 正文抽取管线：预清洗 → 语义容器收窄 → 噪声黑名单 → Markdown 转换 ----------

// webMainToMarkdown 网页主文本管线的入口。
func webMainToMarkdown(page, pageURL string) string {
	clean := webPreClean(page)
	content := webPickMainContent(clean)
	content = webDropNoise(content)
	return webContentToMarkdown(content, pageURL)
}

// webPreClean 删注释与确定无正文价值的整块（script/style 等），
// 为容器收窄提供干净的文本量基准。
func webPreClean(page string) string {
	s := webReComment.ReplaceAllString(page, " ")
	for _, re := range webReDropBlocks {
		s = re.ReplaceAllString(s, " ")
	}
	return s
}

type webTagInfo struct {
	name  string
	close bool
	start int
	end   int
	attrs string
}

var webVoidTags = map[string]bool{
	"br": true, "img": true, "hr": true, "input": true, "meta": true,
	"link": true, "source": true, "wbr": true, "col": true, "area": true,
	"embed": true, "track": true,
}

// webIterTags 遍历 s 里所有标签边界。假设第一个 > 结束标签（属性值含 > 极罕见，可牺牲）；
// 注释按 --> 配对跳过。visit 返回 false 提前终止。
func webIterTags(s string, visit func(t webTagInfo) bool) {
	for i := 0; i < len(s); {
		lt := strings.IndexByte(s[i:], '<')
		if lt < 0 {
			return
		}
		start := i + lt
		rest := s[start:]
		if strings.HasPrefix(rest, "<!--") {
			idx := strings.Index(rest, "-->")
			if idx < 0 {
				return
			}
			i = start + idx + 3
			continue
		}
		gt := strings.IndexByte(rest, '>')
		if gt < 0 {
			return
		}
		end := start + gt + 1
		inner := strings.TrimSpace(s[start+1 : end-1])
		t := webTagInfo{start: start, end: end}
		if strings.HasPrefix(inner, "/") {
			t.close = true
			inner = strings.TrimSpace(inner[1:])
		}
		nameEnd := 0
		for nameEnd < len(inner) {
			c := inner[nameEnd]
			if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
				c == '-' || c == '_' || c == ':' {
				nameEnd++
				continue
			}
			break
		}
		if nameEnd == 0 {
			i = end
			continue
		}
		t.name = strings.ToLower(inner[:nameEnd])
		if !t.close {
			t.attrs = inner[nameEnd:]
		}
		if !visit(t) {
			return
		}
		i = end
	}
}

// webBlockRange 从开标签 t 起按同名标签平衡扫描，返回内容区间 [t.end, 闭标签 end)。
// 未找到配对闭标签返回 false（宁可跳过也不吞半页）。
func webBlockRange(s string, t webTagInfo) (int, int, bool) {
	if t.close || webVoidTags[t.name] {
		return 0, 0, false
	}
	depth := 1
	found := false
	end := 0
	webIterTags(s[t.end:], func(u webTagInfo) bool {
		if u.name != t.name {
			return true
		}
		if u.close {
			depth--
			if depth == 0 {
				end = t.end + u.end
				found = true
				return false
			}
			return true
		}
		if !webVoidTags[u.name] {
			depth++
		}
		return true
	})
	if !found {
		return 0, 0, false
	}
	return t.end, end, true
}

func webFindAllTags(s string, pred func(webTagInfo) bool) []webTagInfo {
	var out []webTagInfo
	webIterTags(s, func(t webTagInfo) bool {
		if pred(t) {
			out = append(out, t)
		}
		return true
	})
	return out
}

// webClassTokens 从标签属性里取 class/id 的值，按非字母数字分词（小写）。
var webReTagChar = regexp.MustCompile(`[^a-z0-9]+`)

func webClassTokens(attrs string) map[string]bool {
	out := map[string]bool{}
	for _, m := range webReClassAttr.FindAllStringSubmatch(attrs, 4) {
		val := ""
		for _, g := range []int{2, 3, 4, 6, 7, 8} {
			if len(m) > g && m[g] != "" {
				val = strings.ToLower(m[g])
				break
			}
		}
		for _, w := range webReTagChar.Split(val, -1) {
			if w != "" {
				out[w] = true
			}
		}
	}
	return out
}

// webNoiseTokens class/id 命中这些词的块整体丢弃。刻意不含 header/footer：
// 「article-header」这类正文标题容器会被误删；站点头尾噪声靠语义收窄排除。
var webNoiseTokens = map[string]bool{
	"nav": true, "navbar": true, "menu": true, "sidebar": true,
	"comment": true, "comments": true,
	"advert": true, "adverts": true, "advertisement": true, "advertising": true,
	"ads": true, "ad": true,
	"banner": true, "promo": true, "promotion": true, "promotions": true,
	"related": true, "recommend": true, "recommended": true,
	"recommendation": true, "recommendations": true,
	"cookie": true, "cookies": true, "consent": true,
	"breadcrumb": true, "breadcrumbs": true,
	"pagination": true, "pager": true,
	"newsletter": true, "subscribe": true, "subscription": true,
	"social": true, "share": true, "sharing": true,
	"sponsor": true, "sponsors": true,
	"popup": true, "modal": true, "overlay": true,
	"tracking": true, "analytics": true, "seo": true,
	"search": true, "searchbox": true,
	"hidden": true, "offscreen": true, "skip": true,
	"widget": true, "widgets": true, "masthead": true,
}

// webMainTokens id/class 命中这些词的容器视为语义正文候选。
var webMainTokens = map[string]bool{
	"content": true, "main": true, "post": true, "article": true, "entry": true,
}

// webRuneTextLen 剥标签、解码实体后统计非空白字符数，用于收窄与删除决策。
func webRuneTextLen(s string) int {
	t := webReTag.ReplaceAllString(s, " ")
	t = html.UnescapeString(t)
	n := 0
	for _, r := range t {
		if !unicode.IsSpace(r) {
			n++
		}
	}
	return n
}

// webPickMainContent 语义容器收窄：article → main → role=main → id/class 容器词。
// 收窄条件：容器文本 ≥200 字且占全文 ≥25%，防止把摘要块当正文、或误删正文。
func webPickMainContent(s string) string {
	total := webRuneTextLen(s)
	if total < 400 {
		return s
	}
	try := func(t webTagInfo) (string, bool) {
		start, end, ok := webBlockRange(s, t)
		if !ok {
			return "", false
		}
		inner := s[start:end]
		n := webRuneTextLen(inner)
		if n < 200 || n*4 < total {
			return "", false
		}
		return inner, true
	}
	preds := []func(webTagInfo) bool{
		func(t webTagInfo) bool { return t.name == "article" },
		func(t webTagInfo) bool { return t.name == "main" },
		func(t webTagInfo) bool { return !t.close && webReRoleMain.MatchString(t.attrs) },
		func(t webTagInfo) bool {
			if t.name != "div" && t.name != "section" {
				return false
			}
			for w := range webClassTokens(t.attrs) {
				if webMainTokens[w] {
					return true
				}
			}
			return false
		},
	}
	for _, pred := range preds {
		for _, t := range webFindAllTags(s, pred) {
			if inner, ok := try(t); ok {
				return inner
			}
		}
	}
	return s
}

// webDropNoise class/id 命中黑名单的容器整块删除。
// form 有例外：部分 CMS 用 <form> 包全文，内部文本超过 300 字就不删。
func webDropNoise(s string) string {
	type span struct{ start, end int }
	var spans []span
	lastEnd := 0
	webIterTags(s, func(t webTagInfo) bool {
		if t.close || t.start < lastEnd {
			return true
		}
		switch t.name {
		case "div", "section", "ul", "ol", "form", "article", "main", "aside", "nav", "footer", "header":
			noisy := false
			for w := range webClassTokens(t.attrs) {
				if webNoiseTokens[w] {
					noisy = true
					break
				}
			}
			if !noisy {
				return true
			}
			_, end, ok := webBlockRange(s, t)
			if !ok {
				return true
			}
			if t.name == "form" && webRuneTextLen(s[t.end:end]) > 300 {
				return true
			}
			spans = append(spans, span{t.start, end})
			lastEnd = end
		}
		return true
	})
	if len(spans) == 0 {
		return s
	}
	var b strings.Builder
	prev := 0
	for _, sp := range spans {
		b.WriteString(s[prev:sp.start])
		prev = sp.end
	}
	b.WriteString(s[prev:])
	return b.String()
}

// webPreInnerText pre 内部转纯文本：块边界转行、剥标签、解码实体；
// 保留全部空白与缩进（这正是 pre 存在的意义）。
func webPreInnerText(s string) string {
	s = webReBr.ReplaceAllString(s, "\n")
	s = webReBlockClose.ReplaceAllString(s, "\n")
	s = webReTag.ReplaceAllString(s, "")
	s = html.UnescapeString(s)
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return strings.Trim(s, "\n")
}

// webExtractPres 把 pre 块替换为占位符（占一行），转换完成后原样放回 fenced code。
func webExtractPres(s string) (string, []string) {
	var preserved []string
	idx := 0
	out := webRePreBlock.ReplaceAllStringFunc(s, func(m string) string {
		sub := webRePreBlock.FindStringSubmatch(m)
		preserved = append(preserved, webPreInnerText(sub[1]))
		tag := "\x00cadt-pre-" + strconv.Itoa(idx) + "\x00"
		idx++
		return "\n" + tag + "\n"
	})
	return out, preserved
}

// webCodeFence pre 内容包成 Markdown 代码围栏；围栏长度避开内容里的反引号串。
func webCodeFence(code string) string {
	longest := 0
	run := 0
	for _, r := range code {
		if r == '`' {
			run++
			if run > longest {
				longest = run
			}
		} else {
			run = 0
		}
	}
	fence := "```"
	if longest >= 3 {
		fence = strings.Repeat("`", longest+1)
	}
	return fence + "\n" + code + "\n" + fence
}

// webInlineAnchors 锚链接就地转 [text](绝对地址)。无 href、空文本、
// javascript:/mailto:/tel: 只保留文本；文本超 200 字视为匹配异常，放弃转换。
func webInlineAnchors(s, pageURL string) string {
	base, err := url.Parse(pageURL)
	if err != nil {
		base = nil
	}
	count := 0
	return webReAnchor.ReplaceAllStringFunc(s, func(m string) string {
		count++
		if count > 200 {
			return webCleanInline(webReTag.ReplaceAllString(m, " "))
		}
		sub := webReAnchor.FindStringSubmatch(m)
		href := ""
		for _, g := range []int{2, 3, 4} {
			if len(sub) > g && sub[g] != "" {
				href = sub[g]
				break
			}
		}
		text := webCleanInline(sub[5])
		if text == "" {
			return ""
		}
		if href == "" {
			return text
		}
		if len([]rune(text)) > 200 {
			return text
		}
		href = html.UnescapeString(strings.TrimSpace(href))
		lower := strings.ToLower(href)
		if strings.HasPrefix(lower, "javascript:") ||
			strings.HasPrefix(lower, "mailto:") ||
			strings.HasPrefix(lower, "tel:") {
			return text
		}
		if base != nil {
			if ref, perr := base.Parse(href); perr == nil && (ref.Scheme == "http" || ref.Scheme == "https") {
				ref.Fragment = ""
				href = ref.String()
			}
		}
		href = strings.ReplaceAll(href, " ", "%20")
		href = strings.ReplaceAll(href, "(", "%28")
		href = strings.ReplaceAll(href, ")", "%29")
		return "[" + text + "](" + href + ")"
	})
}

// webContentToMarkdown 把清洗后的 HTML 转 Markdown 正文：
// pre→围栏代码、锚点就地化、标题→#、列表→-、表格→| 行、行内样式→**/*。
func webContentToMarkdown(content, pageURL string) string {
	text, pres := webExtractPres(content)
	text = webInlineAnchors(text, pageURL)
	text = webReInlineBold.ReplaceAllString(text, "**$1**")
	text = webReInlineItalic.ReplaceAllString(text, "*$1*")
	text = webReInlineCode.ReplaceAllStringFunc(text, func(m string) string {
		sub := webReInlineCode.FindStringSubmatch(m)
		body := sub[1]
		if strings.Contains(body, "`") {
			return "`` " + body + " ``"
		}
		return "`" + body + "`"
	})
	text = webReImgTag.ReplaceAllStringFunc(text, func(m string) string {
		alt := ""
		if sub := webReImgAlt.FindStringSubmatch(m); len(sub) > 1 {
			for _, g := range []int{2, 3, 4} {
				if len(sub) > g && sub[g] != "" {
					alt = sub[g]
					break
				}
			}
			alt = strings.TrimSpace(webCleanInline(alt))
		}
		if alt == "" {
			return " "
		}
		return " [图片: " + alt + "] "
	})
	text = webReHrTag.ReplaceAllString(text, "\n---\n")
	text = webReHOpen.ReplaceAllStringFunc(text, func(m string) string {
		sub := webReHOpen.FindStringSubmatch(m)
		return "\n" + strings.Repeat("#", int(sub[1][0]-'0')) + " "
	})
	text = webReLiOpen.ReplaceAllString(text, "\n- ")
	text = webReTrOpen.ReplaceAllString(text, "\n| ")
	text = webReCellClose.ReplaceAllString(text, " | ")
	text = webReTrClose.ReplaceAllString(text, " |\n")
	text = webReBr.ReplaceAllString(text, "\n")
	text = webReBlockCloseMD.ReplaceAllString(text, "\n")
	text = webReTag.ReplaceAllString(text, " ")
	text = html.UnescapeString(text)
	text = webNormalizeText(text)
	for i, code := range pres {
		tag := "\x00cadt-pre-" + strconv.Itoa(i) + "\x00"
		if strings.Contains(text, tag) {
			text = strings.ReplaceAll(text, tag, webCodeFence(code))
		}
	}
	return text
}

func webExtractLinks(page, pageURL string) []map[string]string {
	base, err := url.Parse(pageURL)
	if err != nil {
		return nil
	}
	seen := make(map[string]bool)
	links := make([]map[string]string, 0, 16)
	for _, m := range webReAnchor.FindAllStringSubmatch(page, 160) {
		href := ""
		for _, idx := range []int{2, 3, 4} {
			if len(m) > idx && m[idx] != "" {
				href = m[idx]
				break
			}
		}
		href = html.UnescapeString(strings.TrimSpace(href))
		lower := strings.ToLower(href)
		if href == "" || strings.HasPrefix(href, "#") ||
			strings.HasPrefix(lower, "javascript:") ||
			strings.HasPrefix(lower, "mailto:") ||
			strings.HasPrefix(lower, "tel:") {
			continue
		}
		ref, err := base.Parse(href)
		if err != nil || (ref.Scheme != "http" && ref.Scheme != "https") {
			continue
		}
		ref.Fragment = ""
		abs := ref.String()
		if seen[abs] {
			continue
		}
		text := ""
		if len(m) > 5 {
			text = webTruncateRunesOnly(webCleanInline(m[5]), 120)
		}
		if text == "" {
			continue
		}
		seen[abs] = true
		links = append(links, map[string]string{"text": text, "url": abs})
		if len(links) >= webMaxLinks {
			break
		}
	}
	return links
}

func webStripHTMLBlocks(page string) string {
	s := webReComment.ReplaceAllString(page, " ")
	for _, re := range webReDropBlocks {
		s = re.ReplaceAllString(s, " ")
	}
	s = webReBr.ReplaceAllString(s, "\n")
	s = webReBlockClose.ReplaceAllString(s, "\n")
	s = webReCellClose.ReplaceAllString(s, " | ")
	s = webReLiOpen.ReplaceAllString(s, "\n- ")
	s = webReTrOpen.ReplaceAllString(s, "\n")
	s = webReHeadOpen.ReplaceAllString(s, "\n")
	s = webReTag.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	return webNormalizeText(s)
}

func webNormalizeText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	blank := false
	for _, line := range lines {
		line = strings.TrimSpace(webReSpaces.ReplaceAllString(line, " "))
		// 表格行（首尾都是 |）保留定界符，Markdown 表格靠它们对齐单元格
		if !(strings.HasPrefix(line, "|") && strings.HasSuffix(line, "|")) {
			line = strings.Trim(line, "| ")
		}
		if line == "" || line == "-" || line == "•" || line == "|" {
			if len(out) > 0 && !blank {
				out = append(out, "")
				blank = true
			}
			continue
		}
		out = append(out, line)
		blank = false
	}
	for len(out) > 0 && out[len(out)-1] == "" {
		out = out[:len(out)-1]
	}
	return strings.Join(out, "\n")
}

func webCleanInline(s string) string {
	s = webReTag.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	s = webReSpaces.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}

func webSniffCharset(raw []byte) string {
	head := raw
	if len(head) > 4096 {
		head = head[:4096]
	}
	if m := webReMetaChars.FindSubmatch(head); len(m) > 1 {
		return webNormalizeCharset(string(m[1]))
	}
	return ""
}

func webNormalizeCharset(cs string) string {
	switch strings.ToLower(strings.TrimSpace(cs)) {
	case "gb2312", "gbk", "x-gbk":
		return "gbk"
	case "gb18030":
		return "gb18030"
	case "utf-8", "utf8":
		return "utf-8"
	case "iso-8859-1", "latin1", "latin-1":
		return "iso-8859-1"
	case "us-ascii", "ascii":
		return "us-ascii"
	}
	return ""
}

func webTruncateRunes(s string, max int) (string, bool) {
	if max <= 0 {
		return "", len(s) > 0
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s, false
	}
	return string(runes[:max]), true
}

func webTruncateRunesOnly(s string, max int) string {
	out, _ := webTruncateRunes(s, max)
	return out
}
