// render.go：把 bridge.json 的声明渲染成 aigen 执行规格并执行——桥的唯一执行引擎。
//
// 一次调用 = 渲染请求 → 加固发送（aigen.HTTPRequest）→ 提取/落盘（aigen.SaveProducts
// 或本地二进制落盘）→ 归一结果。异步工具只做「单次提交 / 单次查询 / 单次取消」；
// job 记录由主程序持有，桥不保存任何任务状态。
package mcpbridge

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"mime"
	"mime/multipart"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"datalens/internal/aigen"
	"datalens/internal/atomfile"
)

// Payload 是归一后的工具结果（MCP tools/call 把它序列化进 text content）。
type Payload struct {
	OK        bool              `json:"ok"`
	Text      string            `json:"text,omitempty"`
	Files     []aigen.SavedFile `json:"files,omitempty"`
	JobID     string            `json:"jobId,omitempty"`
	Status    string            `json:"status,omitempty"`
	Price     *Price            `json:"price,omitempty"`
	Usage     map[string]any    `json:"usage,omitempty"`
	Retryable bool              `json:"retryable,omitempty"`
}

// ExecuteTool 执行一个桥工具（含 __status / __cancel 的派生形态）。
func ExecuteTool(cfg Config, name string, args map[string]any, version string) (Payload, error) {
	if strings.HasSuffix(name, "__status") {
		baseName := strings.TrimSuffix(name, "__status")
		tool, ok := cfg.Tools[baseName]
		if !ok || tool.Async == nil {
			return Payload{}, fmt.Errorf("未知的异步查询工具：%s", name)
		}
		return asyncStatus(cfg, tool, args, version)
	}
	if strings.HasSuffix(name, "__cancel") {
		baseName := strings.TrimSuffix(name, "__cancel")
		tool, ok := cfg.Tools[baseName]
		if !ok || tool.Async == nil {
			return Payload{}, fmt.Errorf("未知的异步取消工具：%s", name)
		}
		return asyncCancel(cfg, tool, args, version)
	}
	tool, ok := cfg.Tools[name]
	if !ok {
		return Payload{}, fmt.Errorf("未知工具：%s", name)
	}
	if tool.Async != nil {
		return asyncSubmit(cfg, tool, args, version)
	}
	return executeSync(cfg, tool, args, version)
}

// executeSync：同步单请求。
func executeSync(cfg Config, base Tool, args map[string]any, version string) (Payload, error) {
	tool := selectVariant(base, args)
	resp, endpoint, headers, err := doRequest(cfg, tool, args, version, "")
	if err != nil {
		return Payload{}, err
	}
	return handleResponse(cfg, tool, resp, args, endpoint, headers, version)
}

// asyncSubmit：提交任务，返回远端 jobId。
func asyncSubmit(cfg Config, tool Tool, args map[string]any, version string) (Payload, error) {
	resp, _, _, err := doRequest(cfg, tool, args, version, "")
	if err != nil {
		return Payload{}, err
	}
	parsed, err := parseBody(resp)
	if err != nil {
		return Payload{}, err
	}
	values := extractPath(parsed, tool.Async.JobIDPath)
	if len(values) == 0 || strings.TrimSpace(fmt.Sprint(values[0])) == "" {
		return Payload{}, fmt.Errorf("提交响应里没有jobId（jobIdPath=%s 未命中）", tool.Async.JobIDPath)
	}
	jobID := strings.TrimSpace(fmt.Sprint(values[0]))
	return Payload{OK: true, JobID: jobID, Status: "submitted",
		Text: "已提交，jobId=" + jobID + "；用 " + strings.TrimSuffix(strings.TrimSpace(tool.Async.Poll.Path), " ") + " 轮询（工具名后缀 __status）"}, nil
}

// asyncStatus：查询一次远端状态；完成时按 fetch 声明取产物。
func asyncStatus(cfg Config, tool Tool, args map[string]any, version string) (Payload, error) {
	jobID := argString(args, "jobId")
	if jobID == "" {
		return Payload{}, fmt.Errorf("缺少 jobId")
	}
	vars := cloneArgs(args)
	vars["jobId"] = jobID
	poll := tool.Async.Poll
	// 轮询可带请求体（硅基流动等：POST /video/status {requestId}）。带体时缺省 POST，
	// 否则维持「派生请求走 GET」的既有口径。
	var pollBody map[string]any
	if poll.Body != nil {
		pollBody = renderObject(poll.Body, vars, 0)
	}
	pollMethod := poll.Method
	if strings.TrimSpace(pollMethod) == "" && pollBody != nil {
		pollMethod = "POST"
	}
	resp, _, _, err := doRequestWithSpec(cfg, tool, poll.Path, pollMethod, pollBody, vars, version)
	if err != nil {
		return Payload{}, err
	}
	parsed, err := parseBody(resp)
	if err != nil {
		return Payload{}, err
	}
	state := ""
	if poll.StatusPath != "" {
		if values := extractPath(parsed, poll.StatusPath); len(values) > 0 {
			state = strings.TrimSpace(fmt.Sprint(values[0]))
		}
	}
	for _, failed := range poll.Failed {
		if state != "" && strings.EqualFold(state, failed) {
			return Payload{}, fmt.Errorf("远端任务失败（状态 %s）", state)
		}
	}
	done := false
	if poll.StatusPath == "" {
		done = true
	} else {
		for _, okState := range poll.Done {
			if strings.EqualFold(state, okState) {
				done = true
				break
			}
		}
	}
	if !done {
		return Payload{OK: true, Status: "running", Text: "任务进行中（状态 " + state + "）"}, nil
	}
	if tool.Async.Fetch == nil {
		return Payload{OK: true, Status: "succeeded", Text: "任务完成（状态 " + state + "）"}, nil
	}
	fetch := tool.Async.Fetch
	// 取产物同样可带体（与轮询同一个 POST 接口时就这样写）；带体缺省 POST。
	var fetchBody map[string]any
	if fetch.Body != nil {
		fetchBody = renderObject(fetch.Body, vars, 0)
	}
	fetchMethod := fetch.Method
	if strings.TrimSpace(fetchMethod) == "" && fetchBody != nil {
		fetchMethod = "POST"
	}
	merged := Tool{
		Path: fetch.Path, Method: fetch.Method, Response: fetch.Response,
		Result: fetch.Result, ProductsPath: fetch.ProductsPath,
		ProductB64: fetch.ProductB64, ProductURL: fetch.ProductURL,
		SaveTo: fetch.SaveTo, Kind: tool.Kind, Accept: tool.Accept, Price: tool.Price,
	}
	resp2, endpoint2, headers2, err := doRequestWithSpec(cfg, merged, fetch.Path, fetchMethod, fetchBody, vars, version)
	if err != nil {
		return Payload{}, err
	}
	payload, err := handleResponse(cfg, merged, resp2, args, endpoint2, headers2, version)
	if err != nil {
		return Payload{}, err
	}
	payload.Status = "succeeded"
	if payload.Text == "" {
		payload.Text = "任务完成"
	}
	return payload, nil
}

// asyncCancel：调用远端取消端点（缺省 = 不支持）。
func asyncCancel(cfg Config, tool Tool, args map[string]any, version string) (Payload, error) {
	if tool.Cancel == nil || strings.TrimSpace(tool.Cancel.Path) == "" {
		return Payload{}, fmt.Errorf("该工具未声明取消端点")
	}
	jobID := argString(args, "jobId")
	if jobID == "" {
		return Payload{}, fmt.Errorf("缺少 jobId")
	}
	vars := cloneArgs(args)
	vars["jobId"] = jobID
	method := tool.Cancel.Method
	if strings.TrimSpace(method) == "" {
		method = "POST"
	}
	resp, _, _, err := doRequestWithSpec(cfg, tool, tool.Cancel.Path, method, nil, vars, version)
	if err != nil {
		return Payload{}, err
	}
	if resp.Status < 200 || resp.Status >= 300 {
		return Payload{}, httpError(resp)
	}
	return Payload{OK: true, Text: "已请求取消 jobId=" + jobID}, nil
}

// selectVariant：reference 非空时用 edit 具名形态（规则由协议写死，不是用户条件）。
func selectVariant(base Tool, args map[string]any) Tool {
	if base.Edit == nil || !hasReference(args) {
		return base
	}
	return overlayTool(base, *base.Edit)
}

func hasReference(args map[string]any) bool {
	raw, ok := args["reference"]
	if !ok || raw == nil {
		return false
	}
	switch value := raw.(type) {
	case []any:
		for _, item := range value {
			if strings.TrimSpace(fmt.Sprint(item)) != "" {
				return true
			}
		}
		return false
	case []string:
		for _, item := range value {
			if strings.TrimSpace(item) != "" {
				return true
			}
		}
		return false
	default:
		return strings.TrimSpace(fmt.Sprint(value)) != ""
	}
}

func overlayTool(base, edit Tool) Tool {
	out := base
	out.Edit = nil
	if edit.Path != "" {
		out.Path = edit.Path
	}
	if edit.Method != "" {
		out.Method = edit.Method
	}
	if edit.Request != "" {
		out.Request = edit.Request
	}
	if edit.Body != nil {
		out.Body = edit.Body
	}
	if edit.FileField != "" {
		out.FileField = edit.FileField
	}
	if edit.FileParam != "" {
		out.FileParam = edit.FileParam
	}
	if edit.FileParams != "" {
		out.FileParams = edit.FileParams
	}
	if edit.Fields != nil {
		out.Fields = edit.Fields
	}
	if edit.Result != nil {
		out.Result = edit.Result
	}
	if edit.Response != "" {
		out.Response = edit.Response
	}
	if edit.ProductsPath != "" {
		out.ProductsPath = edit.ProductsPath
	}
	if edit.ProductB64 != "" {
		out.ProductB64 = edit.ProductB64
	}
	if edit.ProductURL != "" {
		out.ProductURL = edit.ProductURL
	}
	if edit.SaveTo != "" {
		out.SaveTo = edit.SaveTo
	}
	if edit.Kind != "" {
		out.Kind = edit.Kind
	}
	if len(edit.Accept) > 0 {
		out.Accept = edit.Accept
	}
	if edit.MaxBytes != 0 {
		out.MaxBytes = edit.MaxBytes
	}
	if edit.Price != nil {
		out.Price = edit.Price
	}
	return out
}

// doRequest：按工具声明构造并发送一次请求（GET 轮询/取产物也走它）。
func doRequest(cfg Config, tool Tool, args map[string]any, version string, pathOverride string) (aigen.HTTPResult, string, map[string]string, error) {
	return doRequestWithSpec(cfg, tool, pathOverride, "", nil, args, version)
}

func doRequestWithSpec(cfg Config, tool Tool, pathOverride, methodOverride string, extraBody map[string]any, args map[string]any, version string) (aigen.HTTPResult, string, map[string]string, error) {
	vars := buildVars(args)
	headers := authHeaders(cfg)
	// 只有「提交」形态允许 multipart；轮询 / 取产物 / 取消是派生请求（pathOverride 非空），
	// 绝不能重放提交体或重新上传文件。
	if pathOverride == "" && strings.EqualFold(tool.Request, "multipart") {
		spec, endpoint, err := buildMultipartSpec(cfg, tool, vars, headers, version)
		if err != nil {
			return aigen.HTTPResult{}, "", nil, err
		}
		resp := aigen.HTTPRequest(mustJSON(spec), version)
		return resp, endpoint, headers, nil
	}
	path := tool.Path
	if pathOverride != "" {
		path = pathOverride
	}
	endpoint := joinURL(cfg.BaseURL, renderText(path, vars))
	if name := missingPlaceholder(endpoint); name != "" {
		return aigen.HTTPResult{}, "", nil, fmt.Errorf("缺少参数 %s（模板 %s 未渲染）", name, path)
	}
	method := strings.ToUpper(strings.TrimSpace(tool.Method))
	if methodOverride != "" {
		method = strings.ToUpper(strings.TrimSpace(methodOverride))
	} else if pathOverride != "" {
		method = "GET" // 轮询 / 取产物缺省 GET
	}
	if method == "" {
		method = "POST"
	}
	body := map[string]any{}
	// 派生请求（轮询 / 取产物 / 取消）不带提交体；只有提交请求渲染 tool.Body。
	if pathOverride == "" && tool.Body != nil {
		body = renderObject(tool.Body, vars, 0)
	}
	for key, value := range extraBody {
		body[key] = value
	}
	spec := aigen.HTTPSpec{
		URL:        endpoint,
		Method:     method,
		Headers:    headers,
		Proxy:      "",
		TimeoutSec: requestTimeout(tool),
		MaxBytes:   64 << 20,
	}
	if method != "GET" && method != "HEAD" {
		raw, err := json.Marshal(body)
		if err != nil {
			return aigen.HTTPResult{}, "", nil, fmt.Errorf("请求体序列化失败：%w", err)
		}
		if name := missingPlaceholder(string(raw)); name != "" {
			return aigen.HTTPResult{}, "", nil, fmt.Errorf("缺少参数 %s（请求体占位符未渲染）", name)
		}
		spec.Body = string(raw)
		// JSON 请求体必须带 Content-Type，不少服务端（如 TTS）缺它直接 400。
		// 只改本次请求的副本：返回给调用方的 headers 仍只有鉴权头，不会混进产物下载。
		specHeaders := cloneHeaders(headers)
		specHeaders["Content-Type"] = "application/json"
		spec.Headers = specHeaders
	}
	resp := aigen.HTTPRequest(mustJSON(spec), version)
	return resp, endpoint, headers, nil
}

// missingPlaceholder 返回第一个未渲染的 {{name}}；空串 = 全部已替换。
func missingPlaceholder(text string) string {
	start := strings.Index(text, "{{")
	if start < 0 {
		return ""
	}
	end := strings.Index(text[start+2:], "}}")
	if end < 0 {
		return ""
	}
	return strings.TrimSpace(text[start+2 : start+2+end])
}

// buildMultipartSpec：文件字段 + 附加字段；多文件按 fileParams 数组重复。
func buildMultipartSpec(cfg Config, tool Tool, vars map[string]any, headers map[string]string, version string) (aigen.HTTPSpec, string, error) {
	endpoint := joinURL(cfg.BaseURL, renderText(tool.Path, vars))
	if name := missingPlaceholder(endpoint); name != "" {
		return aigen.HTTPSpec{}, "", fmt.Errorf("缺少参数 %s（路径 %s 未渲染）", name, tool.Path)
	}
	method := strings.ToUpper(strings.TrimSpace(tool.Method))
	if method == "" {
		method = "POST"
	}
	limit := tool.MaxBytes
	if limit <= 0 {
		limit = 25 << 20
	}
	var files []fileInput
	if tool.FileParams != "" {
		raw, ok := vars[tool.FileParams]
		if !ok || raw == nil {
			return aigen.HTTPSpec{}, "", fmt.Errorf("缺少文件参数 %s", tool.FileParams)
		}
		list, ok := raw.([]any)
		if !ok {
			list = []any{raw}
		}
		for _, item := range list {
			input, err := readFileInput(item, limit, tool.Accept, endpoint, headers, version)
			if err != nil {
				return aigen.HTTPSpec{}, "", err
			}
			files = append(files, input)
		}
	} else {
		raw, ok := vars[tool.FileParam]
		if !ok || raw == nil {
			return aigen.HTTPSpec{}, "", fmt.Errorf("缺少文件参数 %s", tool.FileParam)
		}
		input, err := readFileInput(raw, limit, tool.Accept, endpoint, headers, version)
		if err != nil {
			return aigen.HTTPSpec{}, "", err
		}
		files = append(files, input)
	}
	if len(files) == 0 {
		return aigen.HTTPSpec{}, "", fmt.Errorf("没有可上传的文件")
	}
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	for _, input := range files {
		part, err := writer.CreateFormFile(tool.FileField, input.name)
		if err != nil {
			return aigen.HTTPSpec{}, "", err
		}
		if _, err := part.Write(input.data); err != nil {
			return aigen.HTTPSpec{}, "", err
		}
	}
	// 字段必须在 Close 之前写入：Close 会写收尾 boundary，之后的字段对解析器不可见。
	for name, value := range renderObject(tool.Fields, vars, 0) {
		text := fmt.Sprint(value)
		if placeholder := missingPlaceholder(text); placeholder != "" {
			return aigen.HTTPSpec{}, "", fmt.Errorf("缺少参数 %s（multipart 字段 %s 未渲染）", placeholder, name)
		}
		if err := writer.WriteField(name, text); err != nil {
			return aigen.HTTPSpec{}, "", err
		}
	}
	writer.Close()
	body := buf.Bytes()
	allHeaders := cloneHeaders(headers)
	allHeaders["Content-Type"] = writer.FormDataContentType()
	return aigen.HTTPSpec{
		URL: endpoint, Method: method, Headers: allHeaders,
		BodyBase64: base64.StdEncoding.EncodeToString(body),
		TimeoutSec: requestTimeout(tool), MaxBytes: 64 << 20,
	}, endpoint, nil
}

type fileInput struct {
	name string
	data []byte
}

func readFileInput(raw any, limit int64, accept []string, endpoint string, headers map[string]string, version string) (fileInput, error) {
	value := strings.TrimSpace(fmt.Sprint(raw))
	if value == "" {
		return fileInput{}, fmt.Errorf("文件参数为空")
	}
	if strings.HasPrefix(value, "http://") || strings.HasPrefix(value, "https://") {
		data, mimeType, err := aigen.DownloadURL(value, endpoint, 60, limit, headers, version)
		if err != nil {
			return fileInput{}, fmt.Errorf("下载远程文件失败：%s", err)
		}
		name := "upload" + extensionForMIME(mimeType)
		return fileInput{name: name, data: data}, nil
	}
	info, err := os.Stat(value)
	if err != nil {
		return fileInput{}, fmt.Errorf("读取文件失败：%w", err)
	}
	if info.IsDir() {
		return fileInput{}, fmt.Errorf("不是文件：%s", value)
	}
	if info.Size() > limit {
		return fileInput{}, fmt.Errorf("文件超过大小上限 %d MB：%s", limit>>20, value)
	}
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(value)), ".")
	if len(accept) > 0 && !containsFold(accept, ext) {
		return fileInput{}, fmt.Errorf("不支持的文件类型 .%s（允许：%s）", ext, strings.Join(accept, " / "))
	}
	data, err := os.ReadFile(value)
	if err != nil {
		return fileInput{}, err
	}
	return fileInput{name: filepath.Base(value), data: data}, nil
}

func containsFold(list []string, value string) bool {
	for _, item := range list {
		if strings.EqualFold(strings.TrimSpace(item), value) {
			return true
		}
	}
	return false
}

// handleResponse：json / binary / products 三种响应形态。
func handleResponse(cfg Config, tool Tool, resp aigen.HTTPResult, args map[string]any, endpoint string, headers map[string]string, version string) (Payload, error) {
	if resp.Error != "" {
		return Payload{Retryable: true}, fmt.Errorf("%s", resp.Error)
	}
	if resp.Status < 200 || resp.Status >= 300 {
		return Payload{Retryable: resp.Status == 408 || resp.Status == 429 || resp.Status >= 500}, httpError(resp)
	}
	response := strings.ToLower(strings.TrimSpace(tool.Response))
	if response == "" {
		response = "json"
	}
	switch response {
	case "binary":
		return saveBinary(tool, resp, args)
	case "products":
		return saveProducts(cfg, tool, resp, args, endpoint, headers, version)
	case "text":
		// 纯文本响应（Jina Reader 这类直接返回 Markdown 的服务）：原文即结果，
		// 不做 JSON 解析；result 映射在这种形态下无意义，忽略。
		text := strings.TrimSpace(resp.Body)
		if text == "" {
			return Payload{}, fmt.Errorf("响应为空")
		}
		return Payload{OK: true, Text: text, Price: tool.Price}, nil
	default:
		parsed, err := parseBody(resp)
		if err != nil {
			return Payload{}, err
		}
		values := map[string]any{}
		for name, path := range tool.Result {
			hits := extractPath(parsed, path)
			if len(hits) == 1 {
				values[name] = hits[0]
			} else if len(hits) > 1 {
				values[name] = hits
			}
		}
		text := resultText(values, parsed)
		payload := Payload{OK: true, Text: text, Price: tool.Price}
		if usage := usageOf(parsed); usage != nil {
			payload.Usage = usage
		}
		return payload, nil
	}
}

func resultText(values map[string]any, parsed any) string {
	if len(values) == 1 {
		for _, value := range values {
			if text, ok := value.(string); ok {
				return text
			}
		}
	}
	if len(values) > 0 {
		raw, _ := json.Marshal(values)
		return string(raw)
	}
	raw, err := json.Marshal(parsed)
	if err != nil {
		return ""
	}
	return string(raw)
}

func usageOf(parsed any) map[string]any {
	obj, ok := parsed.(map[string]any)
	if !ok {
		return nil
	}
	for _, key := range []string{"usage", "metrics"} {
		if usage, ok := obj[key].(map[string]any); ok {
			return usage
		}
	}
	return nil
}

// saveBinary：binary 响应落盘到 saveTo（缺省 <数据根>/gen/<kind>/YYYY-MM/）。
func saveBinary(tool Tool, resp aigen.HTTPResult, args map[string]any) (Payload, error) {
	dir, fixed, err := resolveSaveTarget(args, tool.SaveTo, tool.Kind)
	if err != nil {
		return Payload{}, err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return Payload{}, fmt.Errorf("创建产物目录失败：%w", err)
	}
	data := []byte(resp.Body)
	if len(data) == 0 {
		return Payload{}, fmt.Errorf("服务端返回了空响应体")
	}
	kind := strings.TrimSpace(tool.Kind)
	if kind == "" {
		kind = "tts"
	}
	ext := extensionForMIME(resp.ContentType)
	if ext == "" {
		ext = ".bin"
	}
	name := fixed
	if name == "" {
		name = fmt.Sprintf("%s-%s-%d%s", kind, time.Now().Format("20060102-150405"), time.Now().UnixNano()%1000, ext)
	}
	path := filepath.Join(dir, name)
	if err := atomfile.WriteFileAtomic(path, data); err != nil {
		return Payload{}, fmt.Errorf("写入产物失败：%w", err)
	}
	file := aigen.SavedFile{Path: path, Bytes: int64(len(data)), MIME: resp.ContentType}
	return Payload{OK: true, Files: []aigen.SavedFile{file}, Price: tool.Price,
		Text: "已保存：" + path + "（" + strconv.FormatInt(file.Bytes, 10) + " 字节）"}, nil
}

// saveProducts：products 形态逐个落盘；部分失败保留已成功的产物。
func saveProducts(cfg Config, tool Tool, resp aigen.HTTPResult, args map[string]any, endpoint string, headers map[string]string, version string) (Payload, error) {
	parsed, err := parseBody(resp)
	if err != nil {
		return Payload{}, err
	}
	var items []any
	if tool.ProductsPath != "" {
		items = extractPath(parsed, tool.ProductsPath)
		if len(items) == 1 {
			if list, ok := items[0].([]any); ok {
				items = list
			}
		}
	} else if list, ok := parsed.([]any); ok {
		items = list
	}
	if len(items) == 0 {
		return Payload{}, fmt.Errorf("响应里没有产物（productsPath=%s）", tool.ProductsPath)
	}
	b64Field := tool.ProductB64
	if b64Field == "" {
		b64Field = "b64_json"
	}
	urlField := tool.ProductURL
	if urlField == "" {
		urlField = "url"
	}
	var products []aigen.ProductItem
	for _, raw := range items {
		// 字符串条目：部分厂商（MiniMax 的 data.image_urls、七牛一类）直接给 URL 数组，
		// 没有对象包裹。按 URL 处理，与 {url: …} 等价。
		if link, ok := raw.(string); ok {
			if strings.TrimSpace(link) != "" {
				products = append(products, aigen.ProductItem{Type: "url", URL: link})
			}
			continue
		}
		obj, _ := raw.(map[string]any)
		if obj == nil {
			continue
		}
		if b64, ok := obj[b64Field].(string); ok && strings.TrimSpace(b64) != "" {
			products = append(products, aigen.ProductItem{Type: "b64", Data: b64})
			continue
		}
		if link, ok := obj[urlField].(string); ok && strings.TrimSpace(link) != "" {
			products = append(products, aigen.ProductItem{Type: "url", URL: link})
		}
	}
	if len(products) == 0 {
		return Payload{}, fmt.Errorf("响应里没有可下载的产物")
	}
	var files []aigen.SavedFile
	var failures []string
	container, err := dataContainerOf(args)
	if err != nil {
		return Payload{}, err
	}
	for idx, item := range products {
		spec := aigen.SaveSpec{
			Workspace:  argString(args, "workspace"),
			OutputPath: argString(args, "outputPath"),
			Kind:       tool.Kind,
			Headers:    headers,
			Endpoint:   endpoint,
			TimeoutSec: requestTimeout(tool),
			Items:      []aigen.ProductItem{item},
		}
		// A 类：缺省 outputPath 时产物落 <数据根>/gen/<kind>/YYYY-MM/；显式 outputPath 是 B 类，留在主目录。
		result := aigen.SaveProductsWithContainer(mustJSON(spec), version, container)
		if result.Error != "" {
			failures = append(failures, fmt.Sprintf("产物 %d：%s", idx+1, result.Error))
			continue
		}
		files = append(files, result.Files...)
	}
	if len(files) == 0 {
		return Payload{}, fmt.Errorf("全部产物落盘失败：%s", strings.Join(failures, "；"))
	}
	text := fmt.Sprintf("已保存 %d 个产物", len(files))
	if len(failures) > 0 {
		text += "（" + strings.Join(failures, "；") + "）"
	}
	return Payload{OK: true, Files: files, Price: tool.Price, Text: text}, nil
}

// resolveSaveTarget 解析 binary 落盘目录；返回固定文件名（saveTo 指向文件时）。
// 落点分类：.cadt/gen/ 下是 A 类（工作区私有数据，跟随工作区数据根）；
// saveTo 指向项目内其它位置是 B 类（项目环境，留在主目录）。
func resolveSaveTarget(args map[string]any, saveTo, kind string) (string, string, error) {
	workspace := strings.TrimSpace(argString(args, "workspace"))
	if workspace == "" {
		return "", "", fmt.Errorf("缺少 workspace（宿主注入的会话根）")
	}
	workspaceAbs, err := filepath.Abs(workspace)
	if err != nil {
		return "", "", err
	}
	container, err := dataContainerOf(args)
	if err != nil {
		return "", "", err
	}
	kind = strings.TrimSpace(kind)
	if kind == "" {
		kind = "tts"
	}
	defaultDir := filepath.Join(dataRootIn(workspaceAbs, container), "gen", kind, time.Now().Format("2006-01"))
	if strings.TrimSpace(saveTo) == "" {
		return defaultDir, "", nil
	}
	rendered := renderText(saveTo, buildVars(args))
	if rendered == "" {
		return defaultDir, "", nil
	}
	if name := missingPlaceholder(rendered); name != "" {
		return "", "", fmt.Errorf("缺少参数 %s（saveTo 模板未渲染）", name)
	}
	if !filepath.IsAbs(rendered) {
		rendered = filepath.Join(workspaceAbs, rendered)
	}
	clean := filepath.Clean(rendered)
	if !pathWithin(workspaceAbs, clean) {
		return "", "", fmt.Errorf("saveTo 越出工作区：%s", saveTo)
	}
	// A 类重定向：项目内 .cadt 之下的落盘路径改到数据容器的 .cadt 之下（外置模式主目录不落盘）。
	clean = rebaseToDataRoot(workspaceAbs, container, clean)
	if strings.HasSuffix(rendered, "/") || strings.HasSuffix(rendered, "\\") || filepath.Ext(clean) == "" {
		return clean, "", nil
	}
	return filepath.Dir(clean), filepath.Base(clean), nil
}

func pathWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// ---------- 占位符渲染 ----------

func buildVars(args map[string]any) map[string]any {
	vars := make(map[string]any, len(args)+4)
	for key, value := range args {
		vars[key] = value
	}
	return vars
}

func cloneArgs(args map[string]any) map[string]any {
	out := make(map[string]any, len(args))
	for key, value := range args {
		out[key] = value
	}
	return out
}

func renderObject(in map[string]any, vars map[string]any, depth int) map[string]any {
	out := make(map[string]any, len(in))
	for key, value := range in {
		out[key] = renderValue(value, vars, depth+1)
	}
	return out
}

func renderValue(value any, vars map[string]any, depth int) any {
	if depth > 4 {
		return value
	}
	switch item := value.(type) {
	case string:
		return renderString(item, vars)
	case map[string]any:
		return renderObject(item, vars, depth)
	case []any:
		out := make([]any, len(item))
		for idx, entry := range item {
			out[idx] = renderValue(entry, vars, depth+1)
		}
		return out
	default:
		return value
	}
}

// renderString：整串恰好是 {{name}} 时按原类型替换；否则做字符串插值。
func renderString(template string, vars map[string]any) any {
	trimmed := strings.TrimSpace(template)
	if strings.HasPrefix(trimmed, "{{") && strings.HasSuffix(trimmed, "}}") {
		name := strings.TrimSpace(trimmed[2 : len(trimmed)-2])
		if value, ok := vars[name]; ok {
			return value
		}
	}
	return renderText(template, vars)
}

func renderText(template string, vars map[string]any) string {
	out := template
	for name, value := range vars {
		out = strings.ReplaceAll(out, "{{"+name+"}}", fmt.Sprint(value))
		out = strings.ReplaceAll(out, "{{ "+name+" }}", fmt.Sprint(value))
	}
	return out
}

// ---------- 响应解析 / URL / 头 ----------

func parseBody(resp aigen.HTTPResult) (any, error) {
	var parsed any
	if err := json.Unmarshal([]byte(resp.Body), &parsed); err != nil {
		snippet := resp.Body
		if len(snippet) > 200 {
			snippet = snippet[:200]
		}
		return nil, fmt.Errorf("响应不是合法 JSON（HTTP %d）：%s", resp.Status, snippet)
	}
	return parsed, nil
}

func extractPath(root any, path string) []any {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil
	}
	current := []any{root}
	for _, segment := range strings.Split(path, ".") {
		segment = strings.TrimSpace(segment)
		if segment == "" {
			continue
		}
		var next []any
		for _, item := range current {
			switch node := item.(type) {
			case map[string]any:
				if value, ok := node[segment]; ok {
					next = append(next, value)
				}
			case []any:
				idx, err := strconv.Atoi(segment)
				if err == nil && idx >= 0 && idx < len(node) {
					next = append(next, node[idx])
				}
			}
		}
		current = next
	}
	return current
}

func joinURL(base, path string) string {
	base = strings.TrimRight(strings.TrimSpace(base), "/")
	path = strings.TrimSpace(path)
	if strings.HasPrefix(path, "http://") || strings.HasPrefix(path, "https://") {
		return path
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return base + path
}

func authHeaders(cfg Config) map[string]string {
	headers := map[string]string{}
	if cfg.Auth == nil {
		return headers
	}
	token := strings.TrimSpace(os.Getenv(strings.TrimSpace(cfg.Auth.Env)))
	if token != "" {
		headers["Authorization"] = "Bearer " + token
	}
	return headers
}

func cloneHeaders(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for key, value := range in {
		out[key] = value
	}
	return out
}

func httpError(resp aigen.HTTPResult) error {
	snippet := strings.TrimSpace(resp.Body)
	if len(snippet) > 300 {
		snippet = snippet[:300]
	}
	text := fmt.Sprintf("HTTP %d", resp.Status)
	if snippet != "" {
		text += "：" + snippet
	}
	return fmt.Errorf("%s", text)
}

func requestTimeout(tool Tool) int {
	switch strings.ToLower(strings.TrimSpace(tool.Kind)) {
	case "video":
		return 300
	case "image":
		return 120
	default:
		return 120
	}
}

func extensionForMIME(mimeType string) string {
	base := strings.TrimSpace(strings.Split(mimeType, ";")[0])
	if base == "" {
		return ""
	}
	if exts, err := mime.ExtensionsByType(base); err == nil && len(exts) > 0 {
		return exts[0]
	}
	switch strings.ToLower(base) {
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/mpeg":
		return ".mp3"
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "video/mp4":
		return ".mp4"
	}
	return ""
}

func argString(args map[string]any, key string) string {
	value, ok := args[key]
	if !ok || value == nil {
		return ""
	}
	return strings.TrimSpace(fmt.Sprint(value))
}

func mustJSON(value any) string {
	raw, _ := json.Marshal(value)
	return string(raw)
}
