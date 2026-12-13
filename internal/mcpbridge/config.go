// config.go：HTTP 工具桥的配置模型（bridge.json，人写）与校验。
//
// 桥是「配置层」：把一份声明式 JSON 渲染成 internal/aigen 的执行规格（HTTPSpec +
// SaveSpec）。这里只做解析与静态校验，不发请求、不落盘、不认识任何厂商。
//
// 封闭集合（方案 §7.2）：请求 json / multipart（多文件）；响应 json / binary /
// products；执行 同步 / 异步（单提交 + 单轮询 + 单取产物）。不做多步编排、表达式、
// 条件、循环。
package mcpbridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
)

// Config bridge.json 的完整结构。
type Config struct {
	BaseURL string          `json:"baseUrl"`
	Auth    *Auth           `json:"auth,omitempty"`
	Tools   map[string]Tool `json:"tools"`

	// 预设元数据：只随内置预设文件（presets/*.json）下发；AddPreset 把预设原样
	// 写成 bridge-<id>.json，这些字段随之留在文件头，运行时忽略。Name/group 供
	// 前端「一键接入」下拉显示与分组，hidden=true 的预设不进下拉（自建/内部网关）。
	Name   string `json:"name,omitempty"`
	Group  string `json:"group,omitempty"`
	Hidden bool   `json:"hidden,omitempty"`
}

// Auth 鉴权：Key 从子进程环境变量读取（主程序用 dpapi 解密后注入 env）。
type Auth struct {
	Type string `json:"type"` // bearer
	Env  string `json:"env"`  // 环境变量名
}

// Tool 一个桥工具。Request/Response 是封闭枚举；占位符一律用规范入参名。
type Tool struct {
	Path    string `json:"path"`
	Method  string `json:"method,omitempty"`  // GET / POST（缺省按请求形态推断）
	Request string `json:"request,omitempty"` // json | multipart

	Body       map[string]any `json:"body,omitempty"`       // json 请求体模板
	FileField  string         `json:"fileField,omitempty"`  // multipart 文件字段名
	FileParam  string         `json:"fileParam,omitempty"`  // 单文件入参名（路径 / URL）
	FileParams string         `json:"fileParams,omitempty"` // 多文件入参名（数组）
	Fields     map[string]any `json:"fields,omitempty"`     // multipart 附加字段

	Result       map[string]string `json:"result,omitempty"`          // 输出字段名 → 响应路径
	Response     string            `json:"response,omitempty"`        // json | binary | products
	ProductsPath string            `json:"productsPath,omitempty"`    // products 数组所在路径（缺省根）
	ProductB64   string            `json:"productB64Field,omitempty"` // 缺省 b64_json
	ProductURL   string            `json:"productURLField,omitempty"` // 缺省 url
	SaveTo       string            `json:"saveTo,omitempty"`          // binary 落盘路径模板
	Kind         string            `json:"kind,omitempty"`            // image | video | tts | ...
	Accept       []string          `json:"accept,omitempty"`          // 允许的文件扩展名
	MaxBytes     int64             `json:"maxBytes,omitempty"`        // 单个上传文件上限

	Edit  *Tool  `json:"edit,omitempty"`  // 具名第二形态：reference 非空时使用
	Async *Async `json:"async,omitempty"` // 异步：提交 + 轮询 + 取产物
	Price *Price `json:"price,omitempty"` // 可选费用声明

	// Cancel 异步取消（缺省 = 远端不支持取消）。
	Cancel *Cancel `json:"cancel,omitempty"`
}

// Async 异步任务声明。
type Async struct {
	JobIDPath string `json:"jobIdPath"`
	Poll      Poll   `json:"poll"`
	Fetch     *Fetch `json:"fetch,omitempty"`
}

// Poll 轮询声明。
type Poll struct {
	Path        string         `json:"path"`
	Method      string         `json:"method,omitempty"` // 缺省 GET；带 body 时缺省 POST
	Body        map[string]any `json:"body,omitempty"`   // 轮询请求体模板（部分厂商要求 POST {requestId} 查询）
	IntervalSec int            `json:"intervalSec,omitempty"`
	MaxWaitSec  int            `json:"maxWaitSec,omitempty"`
	StatusPath  string         `json:"statusPath,omitempty"`
	Done        []string       `json:"done,omitempty"`
	Failed      []string       `json:"failed,omitempty"`
}

// Fetch 任务完成后的取产物声明（形状与 Tool 的响应面一致）。
type Fetch struct {
	Path         string            `json:"path"`
	Method       string            `json:"method,omitempty"` // 缺省 GET；带 body 时缺省 POST
	Body         map[string]any    `json:"body,omitempty"`   // 取产物的请求体模板（部分厂商与轮询同一 POST 接口）
	Result       map[string]string `json:"result,omitempty"`
	Response     string            `json:"response,omitempty"`
	ProductsPath string            `json:"productsPath,omitempty"`
	ProductB64   string            `json:"productB64Field,omitempty"`
	ProductURL   string            `json:"productURLField,omitempty"`
	SaveTo       string            `json:"saveTo,omitempty"`
}

// Cancel 取消声明。
type Cancel struct {
	Path   string `json:"path"`
	Method string `json:"method,omitempty"`
}

// Price 费用声明（只有声明时结果里才显示费用估算）。
type Price struct {
	Unit     string  `json:"unit"` // page | image | char | hour | call
	Amount   float64 `json:"amount"`
	Currency string  `json:"currency,omitempty"`
}

var (
	bridgeNameRule = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	envNameRule    = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// LoadConfig 读取并校验 bridge.json。
func LoadConfig(path string) (Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, fmt.Errorf("读取桥配置失败：%w", err)
	}
	return ParseConfig(raw)
}

// ParseConfig 解析并校验配置文本（编辑器保存前也走它）。
func ParseConfig(raw []byte) (Config, error) {
	var cfg Config
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("桥配置不是合法 JSON：%w", err)
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Validate 静态校验：URL 白名单、鉴权 env、每个工具的封闭枚举与占位符。
func (c Config) Validate() error {
	base := strings.TrimSpace(c.BaseURL)
	if base == "" {
		return errors.New("bridge.json：缺少 baseUrl")
	}
	if len([]rune(c.Name)) > 64 {
		return errors.New("bridge.json：name 过长（≤64 字符）")
	}
	if len([]rune(c.Group)) > 32 {
		return errors.New("bridge.json：group 过长（≤32 字符）")
	}
	if !allowedBaseURL(base) {
		return fmt.Errorf("bridge.json：baseUrl 只支持 https（本机回环可用 http）：%s", base)
	}
	if c.Auth != nil {
		kind := strings.ToLower(strings.TrimSpace(c.Auth.Type))
		if kind != "bearer" {
			return fmt.Errorf("bridge.json：不支持的 auth.type %q（只支持 bearer）", c.Auth.Type)
		}
		if !envNameRule.MatchString(strings.TrimSpace(c.Auth.Env)) {
			return errors.New("bridge.json：auth.env 必须是合法的环境变量名")
		}
	}
	if len(c.Tools) == 0 {
		return errors.New("bridge.json：tools 不能为空")
	}
	names := make([]string, 0, len(c.Tools))
	for name := range c.Tools {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if !bridgeNameRule.MatchString(name) {
			return fmt.Errorf("bridge.json：工具名 %q 不合法（字母数字下划线连字符，最长 64）", name)
		}
		if err := validateTool(name, c.Tools[name], false); err != nil {
			return err
		}
	}
	return nil
}

func validateTool(name string, t Tool, isEdit bool) error {
	label := name
	if isEdit {
		label = name + ".edit"
	}
	if strings.TrimSpace(t.Path) == "" {
		return fmt.Errorf("bridge.json：%s 缺少 path", label)
	}
	req := strings.ToLower(strings.TrimSpace(t.Request))
	if req == "" {
		req = "json"
	}
	if req != "json" && req != "multipart" {
		return fmt.Errorf("bridge.json：%s 的 request 只支持 json / multipart", label)
	}
	resp := strings.ToLower(strings.TrimSpace(t.Response))
	if resp == "" {
		resp = "json"
	}
	if resp != "json" && resp != "binary" && resp != "products" && resp != "text" {
		return fmt.Errorf("bridge.json：%s 的 response 只支持 json / binary / products / text", label)
	}
	if resp == "binary" && strings.TrimSpace(t.SaveTo) == "" {
		return fmt.Errorf("bridge.json：%s 是 binary 响应但缺少 saveTo", label)
	}
	if resp == "products" {
		if kind := strings.TrimSpace(t.Kind); kind != "image" && kind != "video" {
			return fmt.Errorf("bridge.json：%s 是 products 响应但 kind 必须是 image 或 video", label)
		}
	}
	if req == "multipart" {
		if strings.TrimSpace(t.FileField) == "" {
			return fmt.Errorf("bridge.json：%s 是 multipart 但缺少 fileField", label)
		}
		if strings.TrimSpace(t.FileParam) == "" && strings.TrimSpace(t.FileParams) == "" {
			return fmt.Errorf("bridge.json：%s 是 multipart 但缺少 fileParam / fileParams", label)
		}
	}
	if t.MaxBytes < 0 || t.MaxBytes > 1<<30 {
		return fmt.Errorf("bridge.json：%s 的 maxBytes 不合法", label)
	}
	for _, ext := range t.Accept {
		if strings.TrimSpace(ext) == "" || strings.ContainsAny(ext, "/\\.") {
			return fmt.Errorf("bridge.json：%s 的 accept 条目 %q 不合法（只写扩展名，如 png）", label, ext)
		}
	}
	if t.Edit != nil {
		if isEdit {
			return fmt.Errorf("bridge.json：%s.edit 不允许再次嵌套 edit", name)
		}
		if err := validateTool(name, *t.Edit, true); err != nil {
			return err
		}
	}
	if t.Async != nil {
		if strings.TrimSpace(t.Async.JobIDPath) == "" {
			return fmt.Errorf("bridge.json：%s.async 缺少 jobIdPath", label)
		}
		if strings.TrimSpace(t.Async.Poll.Path) == "" {
			return fmt.Errorf("bridge.json：%s.async 缺少 poll.path", label)
		}
		if t.Async.Poll.IntervalSec < 0 || t.Async.Poll.MaxWaitSec < 0 {
			return fmt.Errorf("bridge.json：%s.async 的 intervalSec / maxWaitSec 不能为负", label)
		}
		// 轮询 / 取产物只允许 GET、POST：它们是派生请求，PUT/DELETE 之类没有语义。
		methods := []string{t.Async.Poll.Method}
		if t.Async.Fetch != nil {
			methods = append(methods, t.Async.Fetch.Method)
		}
		for _, m := range methods {
			if v := strings.ToUpper(strings.TrimSpace(m)); v != "" && v != "GET" && v != "POST" {
				return fmt.Errorf("bridge.json：%s.async 的 method 只支持 GET / POST（实际 %q）", label, m)
			}
		}
		if t.Async.Fetch != nil {
			if strings.TrimSpace(t.Async.Fetch.Path) == "" {
				return fmt.Errorf("bridge.json：%s.async.fetch 缺少 path", label)
			}
			if t.Async.Fetch.Response == "binary" && strings.TrimSpace(t.Async.Fetch.SaveTo) == "" {
				return fmt.Errorf("bridge.json：%s.async.fetch 是 binary 但缺少 saveTo", label)
			}
		}
		if t.Cancel != nil && strings.TrimSpace(t.Cancel.Path) == "" {
			return fmt.Errorf("bridge.json：%s.cancel 缺少 path", label)
		}
	}
	if t.Price != nil {
		unit := strings.ToLower(strings.TrimSpace(t.Price.Unit))
		switch unit {
		case "page", "image", "char", "hour", "call":
		default:
			return fmt.Errorf("bridge.json：%s.price.unit 只支持 page / image / char / hour / call", label)
		}
		if t.Price.Amount < 0 {
			return fmt.Errorf("bridge.json：%s.price.amount 不能为负", label)
		}
	}
	return nil
}

// allowedBaseURL：https 一律允许；http 只允许本机回环（沿用 aigen 的信任模型）。
func allowedBaseURL(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" || parsed.User != nil {
		return false
	}
	switch strings.ToLower(parsed.Scheme) {
	case "https":
		return true
	case "http":
		switch strings.ToLower(parsed.Hostname()) {
		case "127.0.0.1", "localhost", "::1":
			return true
		}
	}
	return false
}

// ToolNames 配置声明的工具名（异步工具额外派生 __status / __cancel）。
func (c Config) ToolNames() []string {
	names := make([]string, 0, len(c.Tools)*3)
	base := make([]string, 0, len(c.Tools))
	for name := range c.Tools {
		base = append(base, name)
	}
	sort.Strings(base)
	for _, name := range base {
		names = append(names, name)
		if c.Tools[name].Async != nil {
			names = append(names, name+"__status", name+"__cancel")
		}
	}
	return names
}
