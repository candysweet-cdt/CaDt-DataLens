// Package httpclient：应用页面「接口调试」的 HTTP 请求发送引擎（docs/unfinished-plans/http-debug-client.md）。
//
// 纯引擎包：零 Wails 依赖；诊断日志与大响应落盘根目录经包级变量注入
// （照 internal/sessionindex / internal/mcp 的先例，host_wiring.go 接线）。
//
// 为什么不复用 internal/webtools 的 webClient：那是 AI 联网工具的抓取通道，
// 带 SSRF 防护（netguard 拒内网 / 回环）——接口调试恰恰要能打本机与内网服务
// （localhost 是核心场景），两者的网络边界语义相反，共用会把调试页锁死。
// 本包只服务用户手动发起的 UI 动作，不进 AI 工具链，无审批语义。
//
// 请求 / 响应模型与方案 §3.4 对齐：前端归一化后传 JSON 字符串，Go 返回
// 结构化响应信封（JSON 字符串）。解析与校验失败都走信封的 err 字段，
// 不返回 Go error——前端只做展示。
package httpclient

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
)

// Deps 是宿主注入的引擎依赖（大响应落盘根目录 + 诊断日志）。
// AppDataDir 惰性求值，返回空串时退回系统临时目录；Logf 带 level 前参。
type Deps struct {
	AppDataDir func() string
	Logf       func(level string, format string, args ...any)
}

// 响应体上限（对齐根包 largeFileBytes / maxFileBytes 口径，不发明新数字）。
// 包级变量而非常量：测试按场景收缩，真实代码路径不变。
var (
	inlineBodyLimit int64 = 10 << 20  // ≤10MB 内嵌预览；超出落盘（largeFileBytes）
	hardBodyLimit   int64 = 100 << 20 // 硬顶，超出放弃（maxFileBytes）
	defaultTimeout        = 30 * time.Second
	maxTimeout            = 300 * time.Second
)

// ===== 请求/响应数据类型 =====
// NameValue：请求 / 响应头的通用名值对（可重复——Set-Cookie 多值逐条保留不合并；
// 响应侧按名字排序输出，HTTP/1 线序不可恢复）。
type NameValue struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// partSpec：form-data 的一个字段。Value 与 FilePath 二选一（字段值 / 文件）。
type partSpec struct {
	Name     string `json:"name"`
	Value    string `json:"value,omitempty"`
	FilePath string `json:"filePath,omitempty"`
	Filename string `json:"filename,omitempty"`
}

// bodySpec：请求体。Kind 取 none / raw / urlencoded / formdata / binary。
type bodySpec struct {
	Kind     string     `json:"kind"`
	Text     string     `json:"text,omitempty"`
	Parts    []partSpec `json:"parts,omitempty"`
	FilePath string     `json:"filePath,omitempty"`
}

// request：前端归一化后的请求。Query 与 Auth 已由前端折进 URL / Headers，
// Go 侧不再持有 params / auth 字段（单一真源）。
type request struct {
	ID              string      `json:"id"`
	Method          string      `json:"method"`
	URL             string      `json:"url"`
	Headers         []NameValue `json:"headers"`
	Body            bodySpec    `json:"body"`
	TimeoutMs       int         `json:"timeoutMs"`
	FollowRedirects bool        `json:"followRedirects"`
	VerifyTLS       bool        `json:"verifyTls"`
}

// bodyOut：响应体。Kind 取 text / base64 / file：
//   - text   —— ≤inlineBodyLimit 且按 Content-Type charset 解码成功（UTF-8 / GBK / Latin-1）
//   - base64 —— 二进制内容或未知 charset（前端按需展示 / 试解 UTF-8）
//   - file   —— 超过 inlineBodyLimit，落盘后回传路径（前端给「打开为文件标签页」）
type bodyOut struct {
	Kind     string `json:"kind"`
	Text     string `json:"text,omitempty"`
	Base64   string `json:"base64,omitempty"`
	FilePath string `json:"filePath,omitempty"`
	Size     int64  `json:"size"`
}

// response：返回给前端的完整信封。解析 / 校验 / 网络错误都落 Err，OK=false。
type response struct {
	ID         string      `json:"id"`
	OK         bool        `json:"ok"`
	Err        string      `json:"err,omitempty"`
	Status     int         `json:"status"`
	StatusText string      `json:"statusText,omitempty"`
	Proto      string      `json:"proto,omitempty"`
	Headers    []NameValue `json:"headers,omitempty"`
	Body       bodyOut     `json:"body"`
	TimeMs     int64       `json:"timeMs"`
}

// Service：绑定承载类型（app_core.go 以未导出别名匿名嵌入）。
// **只放确实要暴露给前端的方法**——每个导出方法都会变成前端可调绑定。
// 在途请求的取消表；零值可用（map 惰性初始化）。
type Service struct {
	deps    Deps
	mu      sync.Mutex
	cancels map[string]context.CancelFunc
}

// New 构造绑定承载类型。
func New(deps Deps) *Service { return &Service{deps: deps} }

// 请求方法名按 RFC 7230 token 校验：标准方法全收，自定义方法给一字符集口子。
var tokenRE = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9!#$%&'*+.^_` + "`" + `|~-]*$`)

// abort 表 key 的序列号：同 id 并发 Send（前端理论上被「停止」按钮挡住，但绑定是全局面）
// 会让后发 register 覆盖先发条目，先发结束的 unregister 若按裸 id 盲删会把后发的登记一起删掉。
// key = id + 分隔符 + 自增序号；abort 按 id 前缀命中所有在途条目（对已结束请求 cancel 是 no-op）。
var abortSeq int64

// ===== 绑定入口与取消注册 =====
// SendHttpRequest 发送一个 HTTP 请求并返回响应信封 JSON。
// req 为 request 的 JSON 字符串；任何失败都以 {ok:false, err:…} 信封返回。
func (s *Service) SendHttpRequest(req string) string {
	r, perr := parseRequest(req)
	if perr != nil {
		return marshalResponse(&response{ID: r.ID, Err: perr.Error()})
	}
	started := time.Now()
	resp := s.doSend(r)
	resp.TimeMs = time.Since(started).Milliseconds()
	if s.deps.Logf != nil {
		// query 里常带 api_key / token，日志只留 host + path
		logURL := r.URL
		if i := strings.Index(logURL, "?"); i >= 0 {
			logURL = logURL[:i]
		}
		if resp.OK {
			s.deps.Logf("info", "httpclient: %s %s -> %d (%dms, %s %dB)", r.Method, logURL, resp.Status, resp.TimeMs, resp.Body.Kind, resp.Body.Size)
		} else {
			s.deps.Logf("info", "httpclient: %s %s -> 失败: %s (%dms)", r.Method, logURL, resp.Err, resp.TimeMs)
		}
	}
	return marshalResponse(resp)
}

// AbortHttpRequest 取消一个在途请求。返回是否命中（未知 / 已结束的 id 返回 false）。
// 同 id 多条在途（理论不发生，防御性保留）全部取消，对已结束请求 cancel 是 no-op。
func (s *Service) AbortHttpRequest(id string) bool {
	id = strings.TrimSpace(id)
	if id == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancels == nil {
		return false
	}
	prefix := id + "\x00"
	hit := false
	for key, cancel := range s.cancels {
		if strings.HasPrefix(key, prefix) {
			cancel()
			delete(s.cancels, key)
			hit = true
		}
	}
	return hit
}

// ── 内部实现 ─────────────────────────────────────────────────────────────

func (s *Service) register(id string, cancel context.CancelFunc) string {
	key := fmt.Sprintf("%s\x00%d", id, atomic.AddInt64(&abortSeq, 1))
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancels == nil {
		s.cancels = make(map[string]context.CancelFunc)
	}
	s.cancels[key] = cancel
	return key
}

func (s *Service) unregister(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.cancels, key)
}

// ===== 请求解析与校验 =====
func parseRequest(raw string) (*request, error) {
	r := &request{}
	if strings.TrimSpace(raw) == "" {
		return r, fmt.Errorf("请求内容为空")
	}
	if err := json.Unmarshal([]byte(raw), r); err != nil {
		return r, fmt.Errorf("请求 JSON 解析失败: %w", err)
	}
	if strings.TrimSpace(r.ID) == "" {
		r.ID = "req-" + newRandomSuffix()
	}
	return r, nil
}

func newRandomSuffix() string {
	buf := make([]byte, 6)
	_, _ = rand.Read(buf) // crypto/rand 失败即用零值，后缀撞名只影响日志可读性
	return hex.EncodeToString(buf)
}

func marshalResponse(resp *response) string {
	out, err := json.Marshal(resp)
	if err != nil {
		// 信封自身序列化失败只可能是极端内存态，回退最小信封
		out, _ = json.Marshal(&response{ID: resp.ID, Err: "响应序列化失败"})
	}
	return string(out)
}

func validate(r *request) error {
	if !tokenRE.MatchString(r.Method) {
		return fmt.Errorf("无效的 HTTP 方法：%q", r.Method)
	}
	u, err := url.Parse(strings.TrimSpace(r.URL))
	if err != nil {
		return fmt.Errorf("URL 解析失败: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("仅支持 http / https，收到 %q", u.Scheme)
	}
	if u.Host == "" {
		return fmt.Errorf("URL 缺少主机名")
	}
	return nil
}

func timeoutOf(r *request) time.Duration {
	if r.TimeoutMs <= 0 {
		return defaultTimeout
	}
	d := time.Duration(r.TimeoutMs) * time.Millisecond
	if d > maxTimeout {
		return maxTimeout
	}
	return d
}

func hasHeader(r *request, name string) bool {
	for _, h := range r.Headers {
		if strings.EqualFold(h.Name, name) {
			return true
		}
	}
	return false
}

// ===== 请求构造与编码（URL / Header / Body / Multipart） =====
// buildHTTPRequest 组装 *http.Request。Query / Auth 已由前端折好，这里只拼头与体。
// 返回值第二个 bool 表示是否强制覆盖 Content-Type（multipart 场景，boundary 必须匹配）。
func buildHTTPRequest(r *request) (*http.Request, error) {
	if err := validate(r); err != nil {
		return nil, err
	}
	var payload io.Reader
	var defaultCT string
	var overrideCT string
	switch r.Body.Kind {
	case "", "none":
		// 无体
	case "raw":
		payload = strings.NewReader(r.Body.Text)
		defaultCT = "text/plain; charset=utf-8"
	case "urlencoded":
		payload = strings.NewReader(encodeURLEncoded(r.Body.Parts))
		defaultCT = "application/x-www-form-urlencoded"
	case "formdata":
		buf := &bytes.Buffer{}
		w := multipart.NewWriter(buf)
		if err := writeMultipart(w, r.Body.Parts); err != nil {
			return nil, err
		}
		if err := w.Close(); err != nil {
			return nil, fmt.Errorf("组装 multipart 失败: %w", err)
		}
		payload = buf
		// boundary 必须来自同一个 writer；用户自设 Content-Type 无法匹配，直接覆盖
		overrideCT = w.FormDataContentType()
	case "binary":
		data, err := readFileCapped(r.Body.FilePath)
		if err != nil {
			return nil, err
		}
		payload = bytes.NewReader(data)
		defaultCT = "application/octet-stream"
	default:
		return nil, fmt.Errorf("无效的请求体类型：%q", r.Body.Kind)
	}

	httpReq, err := http.NewRequest(strings.ToUpper(r.Method), strings.TrimSpace(r.URL), payload)
	if err != nil {
		return nil, fmt.Errorf("构造请求失败: %w", err)
	}
	switch {
	case overrideCT != "":
		httpReq.Header.Set("Content-Type", overrideCT)
	case defaultCT != "" && !hasHeader(r, "Content-Type"):
		httpReq.Header.Set("Content-Type", defaultCT)
	}
	for _, h := range r.Headers {
		name, value := strings.TrimSpace(h.Name), h.Value
		if name == "" || (overrideCT != "" && strings.EqualFold(name, "Content-Type")) {
			continue
		}
		if strings.EqualFold(name, "Host") {
			httpReq.Host = value // Transport 只认 req.Host 字段，头里的 Host 会被丢弃
			continue
		}
		httpReq.Header.Add(name, value)
	}
	return httpReq, nil
}

func encodeURLEncoded(parts []partSpec) string {
	var b strings.Builder
	for i, p := range parts {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(url.QueryEscape(p.Name))
		b.WriteByte('=')
		b.WriteString(url.QueryEscape(p.Value))
	}
	return b.String()
}

// readFileCapped：请求体文件读取带 100MB 上限——响应侧有限流而请求侧没有的话，
// 用户在 UI 选一个几 GB 的文件上传会在读取阶段直接 OOM（不是发送慢，是进程死）。
func readFileCapped(path string) ([]byte, error) {
	stat, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("读取请求体文件失败: %w", err)
	}
	if stat.Size() > hardBodyLimit {
		return nil, fmt.Errorf("请求体文件超过 100 MB 上限（%d 字节）", stat.Size())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("读取请求体文件失败: %w", err)
	}
	return data, nil
}

func writeMultipart(w *multipart.Writer, parts []partSpec) error {
	for _, p := range parts {
		if strings.TrimSpace(p.Name) == "" {
			continue
		}
		if p.FilePath != "" {
			data, err := readFileCapped(p.FilePath)
			if err != nil {
				return err
			}
			filename := p.Filename
			if filename == "" {
				filename = filepath.Base(p.FilePath)
			}
			fw, err := w.CreateFormFile(p.Name, filename)
			if err != nil {
				return err
			}
			if _, err := fw.Write(data); err != nil {
				return err
			}
			continue
		}
		fw, err := w.CreateFormField(p.Name)
		if err != nil {
			return err
		}
		if _, err := io.WriteString(fw, p.Value); err != nil {
			return err
		}
	}
	return nil
}

// 共享 Transport（校验 / 不校验各一）：连接池跨请求复用；按请求新建会以默认 90s
// IdleConnTimeout 挂着不关，连续调试时 socket 缓慢堆积。Client 每请求新建只装
// Timeout 与 CheckRedirect（两者都是请求级语义）。
var (
	sharedTransport     = newTransport(false)
	sharedTransportSkip = newTransport(true)
)

// ===== 传输层与发送（Transport / 客户端 / 错误映射） =====
func newTransport(skipVerify bool) *http.Transport {
	transport := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		ForceAttemptHTTP2:   true,
		TLSHandshakeTimeout: 10 * time.Second,
	}
	if skipVerify {
		// 用户在 UI 显式关闭校验（调试自签证书服务），非默认路径
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} //nolint:gosec
	}
	return transport
}

func clientFor(r *request) *http.Client {
	transport := sharedTransport
	if !r.VerifyTLS {
		transport = sharedTransportSkip
	}
	client := &http.Client{Transport: transport, Timeout: timeoutOf(r)}
	if !r.FollowRedirects {
		client.CheckRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse // 拿到 3xx 响应本身而不是跟随
		}
	}
	return client
}

func (s *Service) doSend(r *request) *response {
	httpReq, err := buildHTTPRequest(r)
	if err != nil {
		return &response{ID: r.ID, Err: err.Error()}
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeoutOf(r))
	defer cancel()
	key := s.register(r.ID, cancel)
	defer s.unregister(key)
	httpReq = httpReq.WithContext(ctx)

	httpResp, err := clientFor(r).Do(httpReq)
	if err != nil {
		return &response{ID: r.ID, Err: mapSendError(err, timeoutOf(r))}
	}
	defer httpResp.Body.Close()

	resp := &response{ID: r.ID, OK: true, Status: httpResp.StatusCode, Proto: httpResp.Proto}
	if idx := strings.IndexByte(httpResp.Status, ' '); idx >= 0 {
		resp.StatusText = httpResp.Status[idx+1:]
	}
	resp.Headers = headersToNameValue(httpResp.Header)
	body, err := readResponseBody(httpResp, s.deps)
	if err != nil {
		resp.OK = false
		resp.Err = err.Error()
		return resp
	}
	resp.Body = body
	return resp
}

func mapSendError(err error, timeout time.Duration) string {
	if errors.Is(err, context.Canceled) {
		return "已取消"
	}
	if errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "Client.Timeout") {
		return fmt.Sprintf("请求超时（%.0f 秒）", timeout.Seconds())
	}
	return err.Error()
}

// ===== 响应头与响应体读取 =====
func headersToNameValue(h http.Header) []NameValue {
	keys := make([]string, 0, len(h))
	for k := range h {
		keys = append(keys, k)
	}
	sortStrings(keys)
	out := make([]NameValue, 0, len(keys))
	for _, k := range keys {
		for _, v := range h.Values(k) {
			out = append(out, NameValue{Name: k, Value: v})
		}
	}
	return out
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

// readResponseBody 限流读取并按大小 / 内容形态决定 text / base64 / file 三态。
func readResponseBody(httpResp *http.Response, deps Deps) (bodyOut, error) {
	raw, err := io.ReadAll(io.LimitReader(httpResp.Body, hardBodyLimit+1))
	if err != nil {
		return bodyOut{}, fmt.Errorf("读取响应体失败: %w", err)
	}
	size := int64(len(raw))
	if size > hardBodyLimit {
		return bodyOut{}, fmt.Errorf("响应体超过 100 MB 上限，已放弃读取")
	}
	if size > inlineBodyLimit {
		path, err := saveLargeBody(raw, deps)
		if err != nil {
			return bodyOut{}, err
		}
		return bodyOut{Kind: "file", FilePath: path, Size: size}, nil
	}
	if isBinaryContentType(effectiveContentType(httpResp.Header.Get("Content-Type"), raw)) {
		return bodyOut{Kind: "base64", Base64: base64.StdEncoding.EncodeToString(raw), Size: size}, nil
	}
	if text, ok := decodeCharset(httpResp.Header.Get("Content-Type"), raw); ok {
		return bodyOut{Kind: "text", Text: text, Size: size}, nil
	}
	return bodyOut{Kind: "base64", Base64: base64.StdEncoding.EncodeToString(raw), Size: size}, nil
}

// ===== 响应解码与落盘清理 =====
// effectiveContentType：服务端未给 Content-Type 时按内容嗅探补齐
// （http.DetectContentType 对文本返回 "text/plain; charset=utf-8"，二进制返回 octet-stream）。
func effectiveContentType(ct string, raw []byte) string {
	if strings.TrimSpace(ct) != "" {
		return ct
	}
	return http.DetectContentType(raw)
}

func isBinaryContentType(ct string) bool {
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		mediaType = strings.TrimSpace(strings.SplitN(ct, ";", 2)[0])
	}
	mediaType = strings.ToLower(mediaType)
	for _, prefix := range []string{"image/", "audio/", "video/", "font/", "multipart/"} {
		if strings.HasPrefix(mediaType, prefix) {
			return true
		}
	}
	switch mediaType {
	case "application/octet-stream", "application/pdf", "application/zip", "application/gzip",
		"application/x-gzip", "application/x-tar", "application/x-7z-compressed", "application/x-rar-compressed",
		"application/wasm", "application/x-protobuf", "application/x-msdownload":
		return true
	}
	return false
}

// decodeCharset 按 Content-Type charset 解码为文本。未知 charset / 解码失败
// 返回 false（调用方回退 base64，由前端按 UTF-8 试解）。
func decodeCharset(ct string, raw []byte) (string, bool) {
	_, params, err := mime.ParseMediaType(ct)
	if err != nil {
		params = nil
	}
	charset := strings.ToLower(strings.TrimSpace(params["charset"]))
	switch charset {
	case "", "utf-8", "utf8":
		if !utf8.Valid(raw) {
			return "", false
		}
		return string(raw), true
	case "gbk", "gb2312", "gb18030":
		out, err := simplifiedchinese.GB18030.NewDecoder().Bytes(raw)
		if err != nil {
			return "", false
		}
		return string(out), true
	case "latin1", "iso-8859-1":
		out, err := charmap.ISO8859_1.NewDecoder().Bytes(raw)
		if err != nil {
			return "", false
		}
		return string(out), true
	case "windows-1252", "cp1252":
		out, err := charmap.Windows1252.NewDecoder().Bytes(raw)
		if err != nil {
			return "", false
		}
		return string(out), true
	case "utf-16", "utf-16le":
		out, err := unicode.UTF16(unicode.LittleEndian, unicode.UseBOM).NewDecoder().Bytes(raw)
		if err != nil {
			return "", false
		}
		return string(out), true
	case "utf-16be":
		out, err := unicode.UTF16(unicode.BigEndian, unicode.UseBOM).NewDecoder().Bytes(raw)
		if err != nil {
			return "", false
		}
		return string(out), true
	default:
		return "", false
	}
}

// saveLargeBody 把超过内嵌预览上限的响应落盘。目录：AppDataDir()/http-responses，
// 未注入或为空时退回系统临时目录。文件保留完整内容（≤ hardBodyLimit 已在读入阶段保证）。
func saveLargeBody(raw []byte, deps Deps) (string, error) {
	root := ""
	if deps.AppDataDir != nil {
		root = deps.AppDataDir()
	}
	if strings.TrimSpace(root) == "" {
		root = os.TempDir()
	}
	dir := filepath.Join(root, "http-responses")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("创建响应落盘目录失败: %w", err)
	}
	path := filepath.Join(dir, fmt.Sprintf("resp-%s-%d.bin", time.Now().Format("20060102-150405"), time.Now().UnixNano()%1000))
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return "", fmt.Errorf("写入大响应文件失败: %w", err)
	}
	cleanupOldResponses(dir, 7*24*time.Hour)
	return path, nil
}

// cleanupOldResponses：落盘目录 7 天保留期，写时顺手清（尽力而为，失败不影响本次落盘）。
func cleanupOldResponses(dir string, maxAge time.Duration) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".bin") {
			continue
		}
		info, err := entry.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, entry.Name())) // 保留期清理失败无需提示
	}
}
