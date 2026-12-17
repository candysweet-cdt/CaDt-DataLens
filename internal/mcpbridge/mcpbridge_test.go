// mcpbridge_test.go：配置校验、渲染、MCP 会话与执行引擎（本地 httptest，不出网）。
package mcpbridge

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPresetsParse(t *testing.T) {
	presets := Presets()
	if len(presets) < 2 {
		t.Fatalf("至少应有 deepseek / candysweet-gateway 两个预设：%+v", presets)
	}
	for _, preset := range presets {
		_, raw, err := PresetByID(preset.ID)
		if err != nil {
			t.Fatalf("读取预设 %s 失败：%v", preset.ID, err)
		}
		cfg, err := ParseConfig(raw)
		if err != nil {
			t.Fatalf("预设 %s 校验失败：%v", preset.ID, err)
		}
		if len(cfg.ToolNames()) == 0 {
			t.Fatalf("预设 %s 没有工具", preset.ID)
		}
	}
}

func TestConfigValidation(t *testing.T) {
	cases := []struct {
		name    string
		raw     string
		wantErr string
	}{
		{"缺 baseUrl", `{"tools":{}}`, "缺少 baseUrl"},
		{"http 非回环", `{"baseUrl":"http://example.com","tools":{"t":{"path":"/x"}}}`, "只支持 https"},
		{"不支持的 request", `{"baseUrl":"https://e.com","tools":{"t":{"path":"/x","request":"form"}}}`, "只支持 json / multipart"},
		{"binary 缺 saveTo", `{"baseUrl":"https://e.com","tools":{"t":{"path":"/x","response":"binary"}}}`, "缺少 saveTo"},
		{"products kind 非法", `{"baseUrl":"https://e.com","tools":{"t":{"path":"/x","response":"products","kind":"tts"}}}`, "kind 必须是 image 或 video"},
		{"multipart 缺 fileField", `{"baseUrl":"https://e.com","tools":{"t":{"path":"/x","request":"multipart","fileParam":"path"}}}`, "缺少 fileField"},
		{"async 缺 jobIdPath", `{"baseUrl":"https://e.com","tools":{"t":{"path":"/x","async":{"poll":{"path":"/p"}}}}}`, "jobIdPath"},
		{"合法", `{"baseUrl":"https://e.com","tools":{"t":{"path":"/x","body":{"q":"{{query}}"},"result":{"text":"answer"}}}}`, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseConfig([]byte(tc.raw))
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("应通过：%v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("应包含 %q，实际 %v", tc.wantErr, err)
			}
		})
	}
}

func TestRenderStringAndPath(t *testing.T) {
	if got := renderString("{{n}}", map[string]any{"n": 3}); got != 3 {
		t.Fatalf("整串占位符应按原类型替换：%#v", got)
	}
	if got := renderText("x-{{a}}-y", map[string]any{"a": "b"}); got != "x-b-y" {
		t.Fatalf("插值不符：%q", got)
	}
	root := map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": "hi"}}}}
	values := extractPath(root, "choices.0.message.content")
	if len(values) != 1 || values[0] != "hi" {
		t.Fatalf("路径提取不符：%+v", values)
	}
}

func TestResolveSaveTargetRejectsEscape(t *testing.T) {
	workspace := t.TempDir()
	if _, _, err := resolveSaveTarget(map[string]any{"workspace": workspace}, "../evil.bin", "tts"); err == nil {
		t.Fatal("saveTo 越界必须拒绝")
	}
	dir, fixed, err := resolveSaveTarget(map[string]any{"workspace": workspace}, "{{workspace}}/.cadt/gen/tts/", "tts")
	if err != nil || fixed != "" || !strings.HasSuffix(filepath.ToSlash(dir), ".cadt/gen/tts") {
		t.Fatalf("目录解析不符：%q %q %v", dir, fixed, err)
	}
}

func TestExecuteSyncJSON(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Content-Type"); got != "application/json" {
			t.Errorf("JSON 请求体必须带 Content-Type: application/json，实际 %q", got)
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["q"] != "hi" {
			t.Errorf("请求体渲染不符：%+v", body)
		}
		_, _ = w.Write([]byte(`{"answer":"ok"}`))
	}))
	defer srv.Close()
	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"echo": {Path: "/echo", Request: "json", Body: map[string]any{"q": "{{query}}"}, Result: map[string]string{"text": "answer"}},
	}}
	payload, err := ExecuteTool(cfg, "echo", map[string]any{"query": "hi"}, "test")
	if err != nil {
		t.Fatal(err)
	}
	if payload.Text != "ok" {
		t.Fatalf("结果不符：%+v", payload)
	}
}

func TestExecuteProductsAndAsync(t *testing.T) {
	png := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	mux := http.NewServeMux()
	mux.HandleFunc("/image", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"data":[{"b64_json":"` + png + `"},{"b64_json":"` + png + `"}]}`))
	})
	mux.HandleFunc("/video", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"job-1"}`))
	})
	mux.HandleFunc("/video/job-1", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"status":"succeeded"}`))
	})
	mux.HandleFunc("/video/job-1/content", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("fake-video"))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	workspace := t.TempDir()
	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"image": {Path: "/image", Request: "json", Body: map[string]any{"prompt": "{{prompt}}"},
			Response: "products", ProductsPath: "data", Kind: "image"},
		"video": {Path: "/video", Request: "json", Body: map[string]any{"prompt": "{{prompt}}"}, Kind: "video",
			Async: &Async{JobIDPath: "id", Poll: Poll{Path: "/video/{{jobId}}", StatusPath: "status", Done: []string{"succeeded"}},
				Fetch: &Fetch{Path: "/video/{{jobId}}/content", Response: "binary", SaveTo: "{{workspace}}/.cadt/gen/video/"}}},
	}}
	img, err := ExecuteTool(cfg, "image", map[string]any{"prompt": "cat", "workspace": workspace}, "test")
	if err != nil {
		t.Fatal(err)
	}
	if len(img.Files) != 2 {
		t.Fatalf("应落盘两张图：%+v", img)
	}
	for _, file := range img.Files {
		if _, err := os.Stat(file.Path); err != nil {
			t.Fatalf("产物不存在：%v", err)
		}
	}

	submit, err := ExecuteTool(cfg, "video", map[string]any{"prompt": "cat", "workspace": workspace}, "test")
	if err != nil {
		t.Fatal(err)
	}
	if submit.JobID != "job-1" {
		t.Fatalf("应返回 jobId：%+v", submit)
	}
	done, err := ExecuteTool(cfg, "video__status", map[string]any{"jobId": "job-1", "workspace": workspace}, "test")
	if err != nil {
		t.Fatal(err)
	}
	if len(done.Files) != 1 || done.Status != "succeeded" {
		t.Fatalf("异步取产物不符：%+v", done)
	}
}

func TestMultipartFieldsReachServer(t *testing.T) {
	filePath := filepath.Join(t.TempDir(), "a.png")
	if err := os.WriteFile(filePath, []byte("png-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	var gotField string
	var gotFile string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Errorf("multipart 解析失败：%v", err)
			return
		}
		gotField = r.FormValue("purpose")
		if file, _, err := r.FormFile("file"); err == nil {
			raw, _ := io.ReadAll(file)
			gotFile = string(raw)
		}
		_, _ = w.Write([]byte(`{"text":"ok"}`))
	}))
	defer srv.Close()
	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"ocr": {Path: "/ocr", Request: "multipart", FileField: "file", FileParam: "path",
			Fields: map[string]any{"purpose": "{{purpose}}"}, Result: map[string]string{"text": "text"}},
	}}
	if _, err := ExecuteTool(cfg, "ocr", map[string]any{"path": filePath, "purpose": "layout"}, "test"); err != nil {
		t.Fatal(err)
	}
	if gotField != "layout" {
		t.Fatalf("multipart 字段必须到达服务端，实际 %q", gotField)
	}
	if gotFile != "png-bytes" {
		t.Fatalf("文件内容不符：%q", gotFile)
	}
}

func TestAsyncPollUsesGETWithoutSubmitBody(t *testing.T) {
	var pollMethod, pollBody, fetchMethod string
	mux := http.NewServeMux()
	mux.HandleFunc("/submit", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"j1"}`))
	})
	mux.HandleFunc("/poll/j1", func(w http.ResponseWriter, r *http.Request) {
		pollMethod = r.Method
		raw, _ := io.ReadAll(r.Body)
		pollBody = string(raw)
		_, _ = w.Write([]byte(`{"status":"succeeded"}`))
	})
	mux.HandleFunc("/fetch/j1", func(w http.ResponseWriter, r *http.Request) {
		fetchMethod = r.Method
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("v"))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"video": {Path: "/submit", Request: "json", Body: map[string]any{"prompt": "{{prompt}}"}, Kind: "video",
			Async: &Async{JobIDPath: "id", Poll: Poll{Path: "/poll/{{jobId}}", StatusPath: "status", Done: []string{"succeeded"}},
				Fetch: &Fetch{Path: "/fetch/{{jobId}}", Response: "binary", SaveTo: "{{workspace}}/.cadt/gen/video/"}}},
	}}
	workspace := t.TempDir()
	if _, err := ExecuteTool(cfg, "video", map[string]any{"prompt": "cat", "workspace": workspace}, "test"); err != nil {
		t.Fatal(err)
	}
	if _, err := ExecuteTool(cfg, "video__status", map[string]any{"jobId": "j1", "workspace": workspace}, "test"); err != nil {
		t.Fatal(err)
	}
	if pollMethod != "GET" || fetchMethod != "GET" {
		t.Fatalf("轮询 / 取产物应为 GET，实际 %q / %q", pollMethod, fetchMethod)
	}
	if pollBody != "" {
		t.Fatalf("轮询不得携带提交体，实际 %q", pollBody)
	}
}

// 轮询 / 取产物可带请求体：带体时缺省 POST，且 {{jobId}} 要渲染进体里
// （硅基流动 /video/status 就是 POST {requestId}）。
func TestAsyncPollAndFetchPostRenderedBody(t *testing.T) {
	var pollMethod, pollBody, fetchMethod, fetchBody string
	mux := http.NewServeMux()
	mux.HandleFunc("/video/submit", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"requestId":"r1"}`))
	})
	mux.HandleFunc("/video/status", func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		if body["requestId"] != "r1" {
			t.Errorf("轮询 / 取产物的 requestId 未渲染：%s", string(raw))
		}
		if pollMethod == "" {
			pollMethod, pollBody = r.Method, string(raw)
			_, _ = w.Write([]byte(`{"status":"Succeed","results":{"videos":[{"url":"` + muxURL + `/file.mp4"}]}}`))
			return
		}
		fetchMethod, fetchBody = r.Method, string(raw)
		_, _ = w.Write([]byte(`{"status":"Succeed","results":{"videos":[{"url":"` + muxURL + `/file.mp4"}]}}`))
	})
	mux.HandleFunc("/file.mp4", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("v"))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	muxURL = srv.URL

	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"video": {Path: "/video/submit", Request: "json", Body: map[string]any{"prompt": "{{prompt}}"}, Kind: "video",
			Async: &Async{JobIDPath: "requestId",
				Poll: Poll{Path: "/video/status", Body: map[string]any{"requestId": "{{jobId}}"},
					IntervalSec: 1, MaxWaitSec: 10, StatusPath: "status", Done: []string{"Succeed"}, Failed: []string{"Failed"}},
				Fetch: &Fetch{Path: "/video/status", Body: map[string]any{"requestId": "{{jobId}}"},
					Response: "products", ProductsPath: "results.videos", ProductURL: "url",
					SaveTo: "{{workspace}}/.cadt/gen/video/"}}},
	}}
	workspace := t.TempDir()
	if _, err := ExecuteTool(cfg, "video", map[string]any{"prompt": "cat", "workspace": workspace}, "test"); err != nil {
		t.Fatal(err)
	}
	payload, err := ExecuteTool(cfg, "video__status", map[string]any{"jobId": "r1", "workspace": workspace}, "test")
	if err != nil {
		t.Fatal(err)
	}
	if payload.Status != "succeeded" {
		t.Fatalf("应完成并取到产物，实际 %+v", payload)
	}
	if pollMethod != "POST" || fetchMethod != "POST" {
		t.Fatalf("带体的轮询 / 取产物应为 POST，实际 %q / %q", pollMethod, fetchMethod)
	}
	if !strings.Contains(pollBody, `"requestId":"r1"`) || !strings.Contains(fetchBody, `"requestId":"r1"`) {
		t.Fatalf("请求体应带上 jobId：poll=%q fetch=%q", pollBody, fetchBody)
	}
}

// muxURL 供异步用例拼产物 URL（httptest 端口在启动后才知道）。
var muxURL string

func TestMissingPlaceholderIsError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("缺少参数时不应发请求")
	}))
	defer srv.Close()
	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"echo": {Path: "/echo", Request: "json", Body: map[string]any{"q": "{{query}}"}, Result: map[string]string{"text": "answer"}},
	}}
	if _, err := ExecuteTool(cfg, "echo", map[string]any{}, "test"); err == nil || !strings.Contains(err.Error(), "缺少参数 query") {
		t.Fatalf("缺少占位符必须报错：%v", err)
	}
}

// 纯文本响应（Jina Reader）：原文即结果；路径里的完整 URL 不能被 joinURL 吃掉协议头。
func TestExecuteTextResponseKeepsEmbeddedURL(t *testing.T) {
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		if r.Method != "GET" {
			t.Errorf("应为 GET，实际 %s", r.Method)
		}
		_, _ = w.Write([]byte("# 标题\n正文"))
	}))
	defer srv.Close()
	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"fetch": {Path: "/{{url}}", Method: "GET", Response: "text"},
	}}
	payload, err := ExecuteTool(cfg, "fetch", map[string]any{"url": "https://example.com/a?b=1"}, "test")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(payload.Text, "正文") {
		t.Fatalf("文本响应应原样返回，实际 %q", payload.Text)
	}
	if !strings.Contains(gotPath, "https://example.com/a") {
		t.Fatalf("路径里的完整 URL 被改写：%q", gotPath)
	}
}

func TestServeRecoversAfterMalformedLine(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"answer":"ok"}`))
	}))
	defer srv.Close()
	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"echo": {Path: "/echo", Request: "json", Body: map[string]any{"q": "{{query}}"}, Result: map[string]string{"text": "answer"}},
	}}
	var input bytes.Buffer
	input.WriteString("not-json\n")
	input.WriteString(`{"jsonrpc":"2.0","id":2,"method":"ping"}` + "\n")
	var output bytes.Buffer
	if err := Serve(cfg, "test", &input, &output); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(output.String()), "\n")
	if len(lines) != 2 || !strings.Contains(lines[0], "JSON 解析失败") || !strings.Contains(lines[1], `"result"`) {
		t.Fatalf("坏行应回 parse error 且继续处理后续请求：%s", output.String())
	}
}

func TestServeToolsListAndCall(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"answer":"ok"}`))
	}))
	defer srv.Close()
	cfg := Config{BaseURL: srv.URL, Tools: map[string]Tool{
		"echo": {Path: "/echo", Request: "json", Body: map[string]any{"q": "{{query}}"}, Result: map[string]string{"text": "answer"}},
	}}
	var input bytes.Buffer
	input.WriteString(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}` + "\n")
	input.WriteString(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}` + "\n")
	input.WriteString(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"query":"hi"}}}` + "\n")
	var output bytes.Buffer
	if err := Serve(cfg, "test", &input, &output); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(output.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("应有三条响应，实际 %d：%s", len(lines), output.String())
	}
	if !strings.Contains(lines[0], `"serverInfo"`) {
		t.Fatalf("initialize 响应不符：%s", lines[0])
	}
	if !strings.Contains(lines[1], `"echo"`) || !strings.Contains(lines[1], `"query"`) {
		t.Fatalf("tools/list 响应不符：%s", lines[1])
	}
	if !strings.Contains(lines[2], `ok`) {
		t.Fatalf("tools/call 响应不符：%s", lines[2])
	}
}
