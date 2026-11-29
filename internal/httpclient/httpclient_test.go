package httpclient

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// parseOut 解析信封。所有测试都以信封为唯一交互面（前端看到的就是这段 JSON）。
func parseOut(t *testing.T, raw string) *response {
	t.Helper()
	out := &response{}
	if err := json.Unmarshal([]byte(raw), out); err != nil {
		t.Fatalf("响应信封不是合法 JSON: %v\n%s", err, raw)
	}
	return out
}

func sendRaw(t *testing.T, raw string) *response {
	t.Helper()
	return parseOut(t, (&Service{}).SendHttpRequest(raw))
}

func mustReq(t *testing.T, mutate func(*request)) string {
	t.Helper()
	r := request{ID: "t1", Method: "GET", URL: "http://example.com/", TimeoutMs: 3000, FollowRedirects: true, VerifyTLS: true}
	mutate(&r)
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return string(b)
}

// TestSendGetEcho：GET 基线——状态 / 头 / 自定义头透传 / 响应体文本 / 耗时字段。
func TestSendGetEcho(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Marker", "hit")
		fmt.Fprintf(w, `{"echo":"%s","ua":%q}`, r.URL.Query().Get("q"), r.Header.Get("X-Test"))
	}))
	defer srv.Close()

	out := sendRaw(t, mustReq(t, func(r *request) {
		r.URL = srv.URL + "/echo?q=hello"
		r.Headers = []NameValue{{Name: "X-Test", Value: "v1"}}
	}))
	if !out.OK || out.Err != "" {
		t.Fatalf("期望成功，得到 %+v", out)
	}
	if out.Status != 200 || out.StatusText != "OK" {
		t.Fatalf("状态解析错误: %d %q", out.Status, out.StatusText)
	}
	if !strings.Contains(out.Proto, "HTTP/") {
		t.Fatalf("Proto 缺失: %q", out.Proto)
	}
	if out.Body.Kind != "text" {
		t.Fatalf("期望 text，得到 %q", out.Body.Kind)
	}
	if !strings.Contains(out.Body.Text, `"echo":"hello"`) || !strings.Contains(out.Body.Text, "v1") {
		t.Fatalf("响应体不符: %q", out.Body.Text)
	}
	found := false
	for _, h := range out.Headers {
		if strings.EqualFold(h.Name, "X-Marker") && h.Value == "hit" {
			found = true
		}
	}
	if !found {
		t.Fatalf("响应头缺失 X-Marker: %+v", out.Headers)
	}
	if out.TimeMs < 0 {
		t.Fatalf("TimeMs 异常: %d", out.TimeMs)
	}
	if out.Body.Size <= 0 {
		t.Fatalf("Size 异常: %d", out.Body.Size)
	}
}

// TestSendPostRaw：raw 体 + 用户自带 Content-Type 透传（不重复注入默认值）。
func TestSendPostRaw(t *testing.T) {
	var gotCT, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotCT, gotBody = r.Header.Get("Content-Type"), string(b)
		w.WriteHeader(201)
	}))
	defer srv.Close()

	out := sendRaw(t, mustReq(t, func(r *request) {
		r.Method = "POST"
		r.URL = srv.URL + "/submit"
		r.Headers = []NameValue{{Name: "Content-Type", Value: "application/json"}}
		r.Body = bodySpec{Kind: "raw", Text: `{"a":1}`}
	}))
	if !out.OK || out.Status != 201 {
		t.Fatalf("期望 201，得到 %+v", out)
	}
	if gotCT != "application/json" || gotBody != `{"a":1}` {
		t.Fatalf("请求体透传错误: ct=%q body=%q", gotCT, gotBody)
	}
}

// TestSendPostRawDefaultCT：raw 且未给 Content-Type → 默认 text/plain。
func TestSendPostRawDefaultCT(t *testing.T) {
	var gotCT string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotCT = r.Header.Get("Content-Type")
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) {
		r.Method = "POST"
		r.URL = srv.URL + "/"
		r.Body = bodySpec{Kind: "raw", Text: "hi"}
	}))
	if !out.OK || !strings.HasPrefix(gotCT, "text/plain") {
		t.Fatalf("默认 Content-Type 错误: %q (%+v)", gotCT, out)
	}
}

// TestSendUrlencoded：urlencoded 字段拼串与转义。
func TestSendUrlencoded(t *testing.T) {
	var gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) {
		r.Method = "POST"
		r.URL = srv.URL + "/"
		r.Body = bodySpec{Kind: "urlencoded", Parts: []partSpec{
			{Name: "a", Value: "1"},
			{Name: "k&y", Value: "v=1"},
		}}
	}))
	if !out.OK {
		t.Fatalf("发送失败: %+v", out)
	}
	if gotBody != "a=1&k%26y=v%3D1" {
		t.Fatalf("urlencoded 错误: %q", gotBody)
	}
}

// TestSendMultipartWithFile：formdata 字段 + 文件字段，服务端按 multipart 解析验证。
func TestSendMultipartWithFile(t *testing.T) {
	file := filepath.Join(t.TempDir(), "upload.txt")
	if err := os.WriteFile(file, []byte("FILE CONTENT"), 0o600); err != nil {
		t.Fatalf("write temp: %v", err)
	}
	var gotField, gotFile, gotFilename string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Errorf("服务端解析 multipart 失败: %v", err)
			return
		}
		gotField = r.FormValue("note")
		f, fh, err := r.FormFile("up")
		if err != nil {
			t.Errorf("缺文件字段: %v", err)
			return
		}
		defer f.Close()
		b, _ := io.ReadAll(f)
		gotFile, gotFilename = string(b), fh.Filename
	}))
	defer srv.Close()

	out := sendRaw(t, mustReq(t, func(r *request) {
		r.Method = "POST"
		r.URL = srv.URL + "/"
		r.Body = bodySpec{Kind: "formdata", Parts: []partSpec{
			{Name: "note", Value: "hello"},
			{Name: "up", FilePath: file},
		}}
	}))
	if !out.OK {
		t.Fatalf("发送失败: %+v", out)
	}
	if gotField != "hello" || gotFile != "FILE CONTENT" || gotFilename != "upload.txt" {
		t.Fatalf("multipart 解析不符: field=%q file=%q name=%q", gotField, gotFile, gotFilename)
	}
}

// TestSendBinary：二进制文件作请求体。
func TestSendBinary(t *testing.T) {
	file := filepath.Join(t.TempDir(), "blob.bin")
	data := []byte{0, 1, 2, 255, 254}
	if err := os.WriteFile(file, data, 0o600); err != nil {
		t.Fatalf("write temp: %v", err)
	}
	var gotCT string
	var gotLen int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotCT, gotLen = r.Header.Get("Content-Type"), len(b)
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) {
		r.Method = "PUT"
		r.URL = srv.URL + "/"
		r.Body = bodySpec{Kind: "binary", FilePath: file}
	}))
	if !out.OK || gotLen != len(data) || gotCT != "application/octet-stream" {
		t.Fatalf("binary 体错误: %+v ct=%q len=%d", out, gotCT, gotLen)
	}
}

// TestRedirectFollowToggle：跟随 → 200；不跟随 → 拿到 301 本身。
func TestRedirectFollowToggle(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/r" {
			http.Redirect(w, r, "/final", http.StatusMovedPermanently)
			return
		}
		w.WriteHeader(200)
	}))
	defer srv.Close()

	followed := sendRaw(t, mustReq(t, func(r *request) { r.URL = srv.URL + "/r" }))
	if !followed.OK || followed.Status != 200 {
		t.Fatalf("跟随重定向失败: %+v", followed)
	}
	notFollowed := sendRaw(t, mustReq(t, func(r *request) {
		r.URL = srv.URL + "/r"
		r.FollowRedirects = false
	}))
	if !notFollowed.OK || notFollowed.Status != 301 || notFollowed.StatusText != "Moved Permanently" {
		t.Fatalf("不跟随应拿 301 本身: %+v", notFollowed)
	}
}

// TestTimeout：慢端点 + 短超时 → 结构化超时错误。
func TestTimeout(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(500 * time.Millisecond)
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) {
		r.URL = srv.URL + "/"
		r.TimeoutMs = 80
	}))
	if out.OK || !strings.Contains(out.Err, "超时") {
		t.Fatalf("期望超时错误，得到 %+v", out)
	}
}

// TestAbort：在途请求经 AbortHttpRequest 取消，返回「已取消」；未知 id 返回 false。
func TestAbort(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
	}))
	defer srv.Close()
	defer close(release)

	svc := &Service{}
	done := make(chan string, 1)
	go func() {
		done <- svc.SendHttpRequest(mustReq(t, func(r *request) {
			r.URL = srv.URL + "/"
			r.TimeoutMs = 20000
		}))
	}()
	time.Sleep(150 * time.Millisecond) // 等请求进入在途表
	if !svc.AbortHttpRequest("t1") {
		t.Fatalf("在途请求未被取消登记命中")
	}
	if svc.AbortHttpRequest("no-such-id") {
		t.Fatalf("未知 id 不应命中")
	}
	out := parseOut(t, <-done)
	if out.OK || !strings.Contains(out.Err, "取消") {
		t.Fatalf("期望已取消，得到 %+v", out)
	}
}

// TestAbortAfterFinish：请求结束后取消表已清理，Abort 返回 false。
func TestAbortAfterFinish(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer srv.Close()
	svc := &Service{}
	out := parseOut(t, svc.SendHttpRequest(mustReq(t, func(r *request) { r.URL = srv.URL + "/" })))
	if !out.OK {
		t.Fatalf("基线请求失败: %+v", out)
	}
	if svc.AbortHttpRequest("t1") {
		t.Fatalf("结束后的请求不应再可取消")
	}
}

// TestCharsetGBK：GBK 响应按 charset 解码；未知 charset 回 base64。
func TestCharsetGBK(t *testing.T) {
	gbk, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte("中文响应"))
	if err != nil {
		t.Fatalf("encode gbk: %v", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset="+r.URL.Query().Get("cs"))
		_, _ = w.Write(gbk)
	}))
	defer srv.Close()

	ok := sendRaw(t, mustReq(t, func(r *request) { r.URL = srv.URL + "/?cs=gbk" }))
	if !ok.OK || ok.Body.Kind != "text" || ok.Body.Text != "中文响应" {
		t.Fatalf("GBK 解码失败: %+v", ok)
	}
	fb := sendRaw(t, mustReq(t, func(r *request) { r.URL = srv.URL + "/?cs=x-unknown" }))
	if !fb.OK || fb.Body.Kind != "base64" || fb.Body.Base64 == "" {
		t.Fatalf("未知 charset 应回 base64: %+v", fb)
	}
}

// TestInvalidUTF8Body：无 charset 且内容非法 UTF-8（声明与实际不符）→ base64 兜底。
func TestInvalidUTF8Body(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte{0xC3, 0x28}) // 非法 UTF-8 序列
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) { r.URL = srv.URL + "/" }))
	if !out.OK || out.Body.Kind != "base64" {
		t.Fatalf("非法 UTF-8 应回 base64: %+v", out)
	}
}

// TestBinaryContentType：image/* 响应回 base64（前端可直接 <img> 展示）。
func TestBinaryContentType(t *testing.T) {
	png := []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(png)
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) { r.URL = srv.URL + "/i.png" }))
	if !out.OK || out.Body.Kind != "base64" || out.Body.Size != int64(len(png)) {
		t.Fatalf("图片应回 base64: %+v", out)
	}
}

// TestLargeResponseToFile：收缩 inlineBodyLimit，大响应落盘回传路径。
func TestLargeResponseToFile(t *testing.T) {
	oldInline, oldRoot := inlineBodyLimit, AppDataDir
	inlineBodyLimit = 4 << 10
	dir := t.TempDir()
	AppDataDir = func() string { return dir }
	defer func() { inlineBodyLimit, AppDataDir = oldInline, oldRoot }()

	payload := strings.Repeat("a", 100<<10)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(payload))
	}))
	defer srv.Close()

	out := sendRaw(t, mustReq(t, func(r *request) { r.URL = srv.URL + "/" }))
	if !out.OK || out.Body.Kind != "file" || out.Body.FilePath == "" {
		t.Fatalf("期望落盘，得到 %+v", out)
	}
	if out.Body.Size != int64(len(payload)) {
		t.Fatalf("Size 不符: %d", out.Body.Size)
	}
	data, err := os.ReadFile(out.Body.FilePath)
	if err != nil || string(data) != payload {
		t.Fatalf("落盘内容不符: %v", err)
	}
	if !strings.Contains(filepath.ToSlash(out.Body.FilePath), "http-responses/") {
		t.Fatalf("落盘目录不符: %q", out.Body.FilePath)
	}
}

// TestHardLimitExceeded：收缩 hardBodyLimit，超顶直接报错而非落盘。
func TestHardLimitExceeded(t *testing.T) {
	old := hardBodyLimit
	hardBodyLimit = 2 << 10
	defer func() { hardBodyLimit = old }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(strings.Repeat("b", 10<<10)))
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) { r.URL = srv.URL + "/" }))
	if out.OK || !strings.Contains(out.Err, "上限") {
		t.Fatalf("期望硬顶报错，得到 %+v", out)
	}
}

// TestTLSToggle：自签证书服务——关校验成功，开校验报错。
func TestTLSToggle(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer srv.Close()

	skip := sendRaw(t, mustReq(t, func(r *request) {
		r.URL = srv.URL + "/"
		r.VerifyTLS = false
	}))
	if !skip.OK {
		t.Fatalf("关校验应成功: %+v", skip)
	}
	strict := sendRaw(t, mustReq(t, func(r *request) {
		r.URL = srv.URL + "/"
		r.VerifyTLS = true
	}))
	if strict.OK || strict.Err == "" {
		t.Fatalf("开校验对自签证书应报错: %+v", strict)
	}
}

// TestHeaderMultiValue：Set-Cookie 多值不合并（逐条保留）。
func TestHeaderMultiValue(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Set-Cookie", "a=1; Path=/")
		w.Header().Add("Set-Cookie", "b=2; Path=/")
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) { r.URL = srv.URL + "/" }))
	count := 0
	for _, h := range out.Headers {
		if strings.EqualFold(h.Name, "Set-Cookie") {
			count++
		}
	}
	if count != 2 {
		t.Fatalf("Set-Cookie 应逐条保留，得到 %d 条: %+v", count, out.Headers)
	}
}

// TestHostHeaderOverride：用户头里的 Host 走 req.Host 字段（服务端看到的 Host 生效）。
func TestHostHeaderOverride(t *testing.T) {
	var gotHost string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHost = r.Host
	}))
	defer srv.Close()
	out := sendRaw(t, mustReq(t, func(r *request) {
		r.URL = srv.URL + "/"
		r.Headers = []NameValue{{Name: "Host", Value: "override.example.com"}}
	}))
	if !out.OK || gotHost != "override.example.com" {
		t.Fatalf("Host 覆盖未生效: %+v got=%q", out, gotHost)
	}
}

// TestRequestValidation：方法 / URL / 体类型的校验都走信封 err。
func TestRequestValidation(t *testing.T) {
	cases := []struct {
		name string
		raw  func(r *request)
		want string
	}{
		{"方法含空格", func(r *request) { r.Method = "BAD METHOD" }, "无效的 HTTP 方法"},
		{"方法为空", func(r *request) { r.Method = "" }, "无效的 HTTP 方法"},
		{"scheme 不支持", func(r *request) { r.URL = "ftp://x/" }, "仅支持 http"},
		{"缺主机", func(r *request) { r.URL = "http://" }, "缺少主机名"},
		{"未知体类型", func(r *request) { r.Method = "POST"; r.Body = bodySpec{Kind: "weird"} }, "无效的请求体类型"},
		{"二进制体文件缺失", func(r *request) { r.Method = "POST"; r.Body = bodySpec{Kind: "binary", FilePath: "Z:/no/such.bin"} }, "读取请求体文件失败"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			out := sendRaw(t, mustReq(t, c.raw))
			if out.OK || !strings.Contains(out.Err, c.want) {
				t.Fatalf("期望 err 含 %q，得到 %+v", c.want, out)
			}
		})
	}
}

// TestParseErrors：坏 JSON / 空内容 → 解析错误信封；空 id 自动补。
func TestParseErrors(t *testing.T) {
	out := sendRaw(t, "{not json")
	if out.OK || !strings.Contains(out.Err, "解析失败") {
		t.Fatalf("坏 JSON 应报解析失败: %+v", out)
	}
	out = sendRaw(t, "")
	if out.OK || !strings.Contains(out.Err, "为空") {
		t.Fatalf("空内容应报错: %+v", out)
	}
	svc := &Service{}
	resp := parseOut(t, svc.SendHttpRequest(mustReq(t, func(req *request) { req.ID = "" })))
	if resp.ID == "" {
		t.Fatalf("空 id 应自动补齐: %+v", resp)
	}
}

// TestCancelTableCleanup：并发请求各自取消互不串扰（取消表按 id 隔离）。
func TestCancelTableCleanup(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
	}))
	defer srv.Close()

	svc := &Service{}
	done1 := make(chan string, 1)
	done2 := make(chan string, 1)
	go func() {
		done1 <- svc.SendHttpRequest(mustReq(t, func(r *request) { r.ID = "c1"; r.URL = srv.URL + "/"; r.TimeoutMs = 20000 }))
	}()
	go func() {
		done2 <- svc.SendHttpRequest(mustReq(t, func(r *request) { r.ID = "c2"; r.URL = srv.URL + "/"; r.TimeoutMs = 20000 }))
	}()
	time.Sleep(150 * time.Millisecond)
	svc.AbortHttpRequest("c1")
	close(release) // 放开 c2 的服务端门闩，让它正常完成
	o1 := parseOut(t, <-done1)
	o2 := parseOut(t, <-done2)
	if o1.OK || !strings.Contains(o1.Err, "取消") {
		t.Fatalf("c1 应被取消: %+v", o1)
	}
	if !o2.OK {
		t.Fatalf("c2 不应被殃及: %+v", o2)
	}
}

// TestMultipartMissingFile：formdata 文件字段路径不存在 → 明确报错。
func TestMultipartMissingFile(t *testing.T) {
	out := sendRaw(t, mustReq(t, func(r *request) {
		r.Method = "POST"
		r.Body = bodySpec{Kind: "formdata", Parts: []partSpec{{Name: "up", FilePath: "Z:/no/such.txt"}}}
	}))
	if out.OK || !strings.Contains(out.Err, "读取请求体文件失败") {
		t.Fatalf("期望文件字段报错，得到 %+v", out)
	}
}

// TestContextDeadlineRespected：ctx 超时口径（timeoutOf 上限 300s）。
func TestTimeoutClamp(t *testing.T) {
	r := &request{TimeoutMs: 0}
	if timeoutOf(r) != defaultTimeout {
		t.Fatalf("0 应取默认值")
	}
	r.TimeoutMs = 10 * 60 * 1000
	if timeoutOf(r) != maxTimeout {
		t.Fatalf("超 300s 应钳到上限")
	}
	r.TimeoutMs = 1500
	if timeoutOf(r) != 1500*time.Millisecond {
		t.Fatalf("正常值应透传")
	}
}

// TestServiceConcurrentAbortMap：map 惰性初始化并发安全（-race 下由 go test 验证）。
func TestServiceConcurrentAbortMap(t *testing.T) {
	svc := &Service{}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = svc.AbortHttpRequest("none")
		}()
	}
	wg.Wait()
}
