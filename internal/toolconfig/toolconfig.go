// toolconfig.go：外部工具来源配置 v2（tools.json）——统一「MCP 工具来源」与「内置提供方」的单一存储模型。
//
// 为什么需要它：v1 把同一件事拆成两份文件两份模型——mcp.json 的 mcpServers{}
// （internal/mcp）与 external-tools.json 的 providers[]+mcpBindings{}
// （internal/webtools）。两者在设置页并列成两种「来源」，而 providers[] 实际
// 只服务 DeepSeek 一家私有契约（internal/webtools/deepseek.go），却暗示了不存在
// 的通用性。v2 收敛成一个模型：
//
//	Source（工具来源，MCP 端点：stdio 或 Streamable HTTP）
//	Tool（来源提供的工具，公开名 mcp__<source>__<tool>）
//	Capability（五个能力槽：内置 / 某来源的某工具 / 关闭）
//	BuiltinProvider（程序自带实现，目前只有 Bing 搜索、自写抓取、DeepSeek 工具 API）
//
// 本包只做纯数据：解析、归一化、校验、原子读写、增量补丁。不 import 任何 internal
// 域（L0 叶子），跨域转换在 internal/mcp 与 internal/webtools 各自的 convert.go，
// 组合与文件位置由根壳注入。
package toolconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"datalens/internal/atomfile"
)

const (
	// Version 是 tools.json 的当前版本。
	Version = 2
	// FileMax 配置文件大小上限（与 v1 的 mcp.json / external-tools.json 同量级）。
	FileMax = 1 << 20
	// MaxSources 来源条数上限：配置里手写条目防膨胀。
	MaxSources = 32
	// MaxArgs / MaxTimeoutMs / MaxNotesChars 与 v1 mcp.json 的口径一致。
	MaxArgs       = 128
	MaxTimeoutMs  = 600000
	MaxNotesChars = 1000
	// MaxEnabledTools 单来源勾选工具数上限（远程来源可能有上千工具，全勾会撑爆上下文）。
	MaxEnabledTools = 256
)

// 传输类型。v2 只认这两种：MCP 2026-07-28 规范里 stdio 与 Streamable HTTP 是仅有的
// 两种传输，HTTP+SSE（2024-11-05）已废弃，不再支持。
const (
	TransportStdio = "stdio"
	TransportHTTP  = "http"
)

// 能力来源模式。
const (
	ModeBuiltin = "builtin"
	ModeSource  = "source"
	ModeOff     = "off"
)

// 内置提供方标识（内置能力的具体实现）。
const (
	BuiltinBing     = "bing"     // 网页搜索：Bing RSS
	BuiltinFetcher  = "fetcher"  // 网页抓取：自写抓取
	BuiltinDeepSeek = "deepseek" // DeepSeek 工具 API：search/fetch/ocr/tts/asr
)

// 鉴权方式（仅 http 传输有意义）。
const (
	AuthNone   = "none"
	AuthBearer = "bearer"
	AuthOAuth  = "oauth"
)

// CapabilityKeys 五种能力的固定顺序（配置、设置页与来源矩阵共用）。
var CapabilityKeys = []string{"search", "fetch", "ocr", "tts", "asr"}

// CapabilityLabels 能力的中文名（错误文案与设置页共用；与 webtools 的同名表保持一致）。
var CapabilityLabels = map[string]string{
	"search": "网页搜索",
	"fetch":  "网页抓取",
	"ocr":    "OCR / 文件解析",
	"tts":    "语音合成",
	"asr":    "语音识别",
}

var (
	// SourceNameRule 来源名：mcp.json 的键、工具 namespace 的唯一来源。
	SourceNameRule = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	// RawToolNameRule 原始工具名（允许 context7.resolve-library-id 这类点号）。
	RawToolNameRule = regexp.MustCompile(`^[A-Za-z0-9_.:@/-]{1,128}$`)
	// keyRefRule 凭据引用：只接受 dpapi:<id>，明文永远不会出现在配置里。
	keyRefRule = regexp.MustCompile(`^dpapi:[A-Za-z0-9._-]{1,64}$`)
	// providerIDRule 内置提供方 id：进 KeyRef（dpapi:builtin-<id>），字符集与长度受限，
	// 否则引用会被归一化静默丢弃、密文在 tool-keys.json 里成孤儿。
	providerIDRule = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// Auth 远程来源的鉴权配置。TokenRef 指向 dpapi 里的凭据，配置文件中不存明文。
type Auth struct {
	Kind     string `json:"kind"`
	TokenRef string `json:"tokenRef,omitempty"`
	// ClientID OAuth 客户端身份：CIMD 时是元数据文档 URL、DCR 时是注册返回的 id。
	// 非机密（授权服务器本就可见），可明文进配置；刷新令牌时必带。
	ClientID string `json:"clientId,omitempty"`
	// ClientMetadataURL 应用发行方托管的 CIMD 元数据文档 URL（发起授权时用：
	// 授权服务器声明支持 CIMD 优先走它）。空 = 只走 DCR 回退。
	ClientMetadataURL string `json:"clientMetadataUrl,omitempty"`
	// ExpiresAt access_token 的本地到期时间（unix 秒）；0 = 未知（每次都尝试用）。
	ExpiresAt int64 `json:"expiresAt,omitempty"`
}

// Source 一个工具来源（MCP 端点）。stdio 与 http 的字段互斥，按 Transport 校验。
type Source struct {
	Transport string `json:"transport"`

	// stdio
	Command string            `json:"command,omitempty"`
	Args    []string          `json:"args,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	Cwd     string            `json:"cwd,omitempty"`

	// http（Streamable HTTP：单端点、每消息一次 POST）
	URL     string            `json:"url,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Auth    *Auth             `json:"auth,omitempty"`

	Enabled          *bool  `json:"enabled,omitempty"` // 缺省 = 启用
	StartupTimeoutMs int    `json:"startupTimeoutMs,omitempty"`
	CallTimeoutMs    int    `json:"callTimeoutMs,omitempty"`
	CloseTimeoutMs   int    `json:"closeTimeoutMs,omitempty"`
	EnabledTools     []string `json:"enabledTools"` // 显式勾选；空 = 一个都不给（安全默认）
	Notes            string `json:"notes,omitempty"`
	// Tombstone 仅增量补丁的 upsert 条目使用：标记「这是更新已有来源」而非新建。
	// 条目已被另一窗口删除时拒绝复活（不落盘，Normalize 清零）。
	Tombstone bool `json:"tombstone,omitempty"`
}

// CapabilityBinding 单个能力槽的来源。
//
//	Mode=builtin → Builtin 指明实现（bing / fetcher / deepseek），deepseek 另带 ProviderID
//	Mode=source  → SourceID + Tool
//	Mode=off     → 其余字段忽略
type CapabilityBinding struct {
	Mode       string `json:"mode"`
	Builtin    string `json:"builtin,omitempty"`
	ProviderID string `json:"providerId,omitempty"`
	SourceID   string `json:"sourceId,omitempty"`
	Tool       string `json:"tool,omitempty"`
}

// BuiltinProvider 内置提供方的一份凭据配置（DeepSeek 多账号 / 多中转）。
type BuiltinProvider struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
	BaseURL string `json:"baseUrl,omitempty"`
	KeyRef  string `json:"keyRef,omitempty"` // dpapi:<id>；空 = 未配置
	// Tombstone 语义同 Source：补丁里标记「更新已有账号」，已被删除则拒绝复活。
	Tombstone bool `json:"tombstone,omitempty"`
}

// Config tools.json 的完整结构。
type Config struct {
	Version    int                `json:"version"`
	Enabled    *bool              `json:"enabled,omitempty"` // MCP 客户端总开关：缺省 = 启用
	Sources    map[string]Source  `json:"sources"`
	Capabilities map[string]CapabilityBinding `json:"capabilities"`
	BuiltinProviders map[string]BuiltinProvider `json:"builtinProviders"`

	SearchCount          int  `json:"searchCount"`
	BridgeMailboxEnabled bool `json:"bridgeMailboxEnabled"`
}

// Default 返回默认配置：搜索/抓取走内置，OCR/语音关闭，无来源。
func Default() Config {
	caps := make(map[string]CapabilityBinding, len(CapabilityKeys))
	for _, key := range CapabilityKeys {
		switch key {
		case "search":
			caps[key] = CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinBing}
		case "fetch":
			caps[key] = CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinFetcher}
		default:
			caps[key] = CapabilityBinding{Mode: ModeOff}
		}
	}
	return Config{
		Version:          Version,
		Sources:          map[string]Source{},
		Capabilities:     caps,
		BuiltinProviders: map[string]BuiltinProvider{},
		SearchCount:      10,
	}
}

// EnabledState 总开关缺省视为启用（与 v1 mcp.json 一致：没有来源时本就零连接）。
func EnabledState(cfg Config) bool {
	return cfg.Enabled == nil || *cfg.Enabled
}

func boolPtr(v bool) *bool { return &v }

// SourceEnabled 单个来源缺省视为启用。
func SourceEnabled(s Source) bool {
	return s.Enabled == nil || *s.Enabled
}

// KeyRef 生成凭据引用（写入配置的唯一形态）。
func KeyRef(id string) string { return "dpapi:" + id }

// IsKeyRef 判断字符串是否是合法的凭据引用。
func IsKeyRef(ref string) bool { return keyRefRule.MatchString(strings.TrimSpace(ref)) }

// ---------------------------------------------------------------------------
// 归一化与校验
// ---------------------------------------------------------------------------

func truncateRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	n := 0
	for i := range s {
		if n == max {
			return s[:i]
		}
		n++
	}
	return s
}

func trimRunes(s string, max int) string {
	return truncateRunes(strings.TrimSpace(s), max)
}

func copyStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, len(in))
	for _, item := range in {
		out = append(out, strings.TrimSpace(item))
	}
	return out
}

// Normalize 补默认值、裁剪越界值、丢弃非法条目（纯函数，同一输入永远同一输出）。
// 非法来源被丢弃而不是报错：读路径不能因为手写文件里多一个坏条目就整份失效。
// 写路径要「被丢弃即报错」，用 NormalizeReport 拿到丢弃原因（Write 就是这么做的）。
func Normalize(cfg Config) Config {
	out, _ := NormalizeReport(cfg)
	return out
}

// NormalizeReport 与 Normalize 同语义，另外返回「哪些条目被丢弃、为什么」。
// 写路径据此把静态丢弃变成显式错误（评审 P0.1-7：「严格」不能只是先归一化再校验）。
func NormalizeReport(cfg Config) (Config, []string) {
	var dropped []string
	out := Default()
	out.Version = Version
	out.Enabled = cfg.Enabled
	out.BridgeMailboxEnabled = cfg.BridgeMailboxEnabled
	if cfg.SearchCount > 0 {
		out.SearchCount = cfg.SearchCount
	}
	if out.SearchCount < 1 {
		out.SearchCount = 1
	}
	if out.SearchCount > 50 {
		out.SearchCount = 50
	}

	out.BuiltinProviders = normalizeBuiltinProviders(cfg.BuiltinProviders)
	knownProviders := out.BuiltinProviders
	for id := range cfg.BuiltinProviders {
		if _, ok := out.BuiltinProviders[id]; !ok {
			dropped = append(dropped, fmt.Sprintf("内置提供方 %q 的 id 不合法（只允许字母数字下划线连字符，最长 64）", id))
		}
	}

	out.Sources = map[string]Source{}
	names := make([]string, 0, len(cfg.Sources))
	for name := range cfg.Sources {
		names = append(names, name)
	}
	sort.Strings(names) // 归一化输出与输入顺序无关（纯函数）
	for _, name := range names {
		if len(out.Sources) >= MaxSources {
			dropped = append(dropped, fmt.Sprintf("工具来源超过上限 %d 个，%q 及之后的条目未保存", MaxSources, name))
			break
		}
		if !SourceNameRule.MatchString(name) {
			dropped = append(dropped, fmt.Sprintf("来源名 %q 不合法（只允许字母数字下划线连字符，最长 32）", name))
			continue
		}
		src, ok := normalizeSource(cfg.Sources[name])
		if !ok {
			dropped = append(dropped, fmt.Sprintf("来源 %q 缺少启动命令或 MCP 端点 URL，未保存", name))
			continue
		}
		out.Sources[name] = src
	}

	for _, key := range CapabilityKeys {
		raw, ok := cfg.Capabilities[key]
		if !ok {
			continue
		}
		out.Capabilities[key] = normalizeBinding(key, raw, out.Sources, knownProviders)
	}
	return out, dropped
}

func normalizeBuiltinProviders(in map[string]BuiltinProvider) map[string]BuiltinProvider {
	out := make(map[string]BuiltinProvider, len(in))
	ids := make([]string, 0, len(in))
	for id := range in {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if len(out) >= MaxSources {
			break
		}
		p := in[id]
		p.ID = trimRunes(p.ID, 64)
		if p.ID == "" {
			p.ID = trimRunes(id, 64)
		}
		if p.ID == "" || !providerIDRule.MatchString(p.ID) {
			continue
		}
		p.Name = trimRunes(p.Name, 60)
		if p.Name == "" {
			p.Name = "DeepSeek " + p.ID
		}
		p.BaseURL = trimRunes(p.BaseURL, 512)
		p.Tombstone = false // 纯请求级标记，绝不落盘
		if ref := strings.TrimSpace(p.KeyRef); IsKeyRef(ref) {
			p.KeyRef = ref
		} else {
			p.KeyRef = "" // 明文或畸形引用一律丢弃：配置里不允许出现明文 Key
		}
		out[p.ID] = p
	}
	return out
}

func normalizeSource(src Source) (Source, bool) {
	out := Source{}
	out.Transport = strings.ToLower(strings.TrimSpace(src.Transport))
	if out.Transport == "" && strings.TrimSpace(src.Command) != "" {
		out.Transport = TransportStdio // 手写条目省略 transport 时按有无 command 推断
	}
	out.Enabled = src.Enabled
	out.StartupTimeoutMs = src.StartupTimeoutMs
	out.CallTimeoutMs = src.CallTimeoutMs
	out.CloseTimeoutMs = src.CloseTimeoutMs
	out.Notes = trimRunes(src.Notes, MaxNotesChars)
	out.EnabledTools = normalizeTools(src.EnabledTools)

	switch out.Transport {
	case TransportStdio:
		out.Command = trimRunes(src.Command, 512)
		if out.Command == "" {
			return Source{}, false
		}
		out.Args = make([]string, 0, len(src.Args))
		for _, arg := range src.Args {
			if len(out.Args) >= MaxArgs {
				break
			}
			out.Args = append(out.Args, trimRunes(arg, 4096))
		}
		if len(src.Env) > 0 {
			out.Env = make(map[string]string, len(src.Env))
			for k, v := range src.Env {
				key := trimRunes(k, 128)
				if key == "" {
					continue
				}
				out.Env[key] = trimRunes(v, 4096)
			}
		}
		out.Cwd = trimRunes(src.Cwd, 1024)
		return out, true
	case TransportHTTP:
		out.URL = trimRunes(src.URL, 1024)
		if out.URL == "" {
			return Source{}, false
		}
		if len(src.Headers) > 0 {
			out.Headers = make(map[string]string, len(src.Headers))
			for k, v := range src.Headers {
				key := trimRunes(k, 128)
				if key == "" {
					continue
				}
				out.Headers[key] = trimRunes(v, 2048)
			}
		}
		out.Auth = normalizeAuth(src.Auth)
		return out, true
	default:
		return Source{}, false
	}
}

func normalizeAuth(in *Auth) *Auth {
	if in == nil {
		return nil
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	switch kind {
	case AuthNone:
		return &Auth{Kind: AuthNone}
	case AuthBearer, AuthOAuth:
		out := &Auth{Kind: kind}
		if ref := strings.TrimSpace(in.TokenRef); IsKeyRef(ref) {
			out.TokenRef = ref
		}
		// ClientID / ClientMetadataURL / ExpiresAt：非机密元数据，透传即可
		// （ClientID 合法性由 Validate 的 https 口径兜底，这里只做裁剪）。
		out.ClientID = strings.TrimSpace(in.ClientID)
		out.ClientMetadataURL = strings.TrimSpace(in.ClientMetadataURL)
		if in.ExpiresAt > 0 {
			out.ExpiresAt = in.ExpiresAt
		}
		return out
	default:
		return nil
	}
}

func normalizeTools(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, tool := range in {
		tool = strings.TrimSpace(tool)
		if tool == "" || seen[tool] || !RawToolNameRule.MatchString(tool) {
			continue
		}
		if len(out) >= MaxEnabledTools {
			break
		}
		seen[tool] = true
		out = append(out, tool)
	}
	return out
}

func normalizeBinding(key string, raw CapabilityBinding, sources map[string]Source, knownProviders map[string]BuiltinProvider) CapabilityBinding {
	mode := strings.ToLower(strings.TrimSpace(raw.Mode))
	switch mode {
	case ModeBuiltin:
		builtin := strings.ToLower(strings.TrimSpace(raw.Builtin))
		// DeepSeek 工具 API 同时覆盖五种能力，所以它对任何能力槽都合法；
		// Bing / 自写抓取只覆盖 search / fetch。
		if builtin == BuiltinDeepSeek {
			// 没有可用账号（未绑 / 已被删 / 已停用）时按关闭处理：执行侧无从发请求。
			pid := pickProvider(raw.ProviderID, knownProviders)
			if pid == "" {
				return CapabilityBinding{Mode: ModeOff}
			}
			return CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinDeepSeek, ProviderID: pid}
		}
		if key != "search" && key != "fetch" {
			return CapabilityBinding{Mode: ModeOff}
		}
		switch key {
		case "search":
			return CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinBing}
		case "fetch":
			return CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinFetcher}
		}
		return CapabilityBinding{Mode: ModeOff}
	case ModeSource:
		sourceID := strings.TrimSpace(raw.SourceID)
		src, ok := sources[sourceID]
		if !ok {
			return CapabilityBinding{Mode: ModeOff}
		}
		tool := strings.TrimSpace(raw.Tool)
		if tool == "" || !RawToolNameRule.MatchString(tool) {
			return CapabilityBinding{Mode: ModeOff}
		}
		// 绑定只能指向该来源已勾选的工具（空勾选 = 一个都不给，沿用 v1 安全默认）。
		if !sourceHasTool(src, tool) {
			return CapabilityBinding{Mode: ModeOff}
		}
		return CapabilityBinding{Mode: ModeSource, SourceID: sourceID, Tool: tool}
	default:
		return CapabilityBinding{Mode: ModeOff}
	}
}

// sourceHasTool 某来源是否勾选了该工具。只认 enabledTools：与执行侧「未勾选即不可见」同口径。
func sourceHasTool(src Source, tool string) bool {
	for _, item := range src.EnabledTools {
		if item == tool {
			return true
		}
	}
	return false
}

// pickProvider 只保留「存在且已启用」的内置提供方 id（停用账号按未配置处理）。
func pickProvider(id string, known map[string]BuiltinProvider) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return ""
	}
	provider, ok := known[id]
	if !ok || !provider.Enabled {
		return ""
	}
	return id
}

// Validate 写入期校验：坏条目当场拒绝落盘（读路径用 Normalize 宽容，写路径严格）。
func Validate(cfg Config) error {
	if cfg.Version != 0 && cfg.Version != Version {
		return fmt.Errorf("tools.json 版本不支持：%d", cfg.Version)
	}
	if len(cfg.Sources) > MaxSources {
		return fmt.Errorf("工具来源超过上限 %d 个", MaxSources)
	}
	for name, src := range cfg.Sources {
		if !SourceNameRule.MatchString(name) {
			return fmt.Errorf("来源名 %q 不合法：只能用字母数字下划线连字符，最长 32", name)
		}
		if err := ValidateSource(name, src); err != nil {
			return err
		}
	}
	for _, key := range CapabilityKeys {
		binding, ok := cfg.Capabilities[key]
		if !ok {
			continue
		}
		if err := validateBinding(key, binding, cfg.Sources, cfg.BuiltinProviders); err != nil {
			return err
		}
	}
	for id, p := range cfg.BuiltinProviders {
		if !providerIDRule.MatchString(strings.TrimSpace(p.ID)) {
			return fmt.Errorf("内置提供方 %q 的 id 不合法（只允许字母数字下划线连字符，最长 64）", id)
		}
		if p.ID != id {
			return fmt.Errorf("内置提供方 %s：条目的 id 字段（%s）与键不一致", id, p.ID)
		}
		if ref := strings.TrimSpace(p.KeyRef); ref != "" && !IsKeyRef(ref) {
			return fmt.Errorf("内置提供方 %s：keyRef 必须是 dpapi:<id> 引用（不允许明文 Key）", id)
		}
	}
	// 0 = 用默认（10）；显式值必须在 1–50。
	if cfg.SearchCount < 0 || cfg.SearchCount > 50 {
		return fmt.Errorf("每次搜索结果数必须在 0（用默认）或 1–50 之间")
	}
	return nil
}

// ValidateSource 校验单个来源条目（写路径严格口径）。
func ValidateSource(name string, s Source) error {
	if !SourceNameRule.MatchString(name) {
		return fmt.Errorf("来源名 %q 不合法：只能用字母数字下划线连字符，最长 32", name)
	}
	if n := utf8.RuneCountInString(s.Notes); n > MaxNotesChars {
		return fmt.Errorf("来源 %s：使用约定 %d 字，超过上限 %d 字", name, n, MaxNotesChars)
	}
	for _, t := range []struct {
		label string
		v     int
	}{{"startupTimeoutMs", s.StartupTimeoutMs}, {"callTimeoutMs", s.CallTimeoutMs}, {"closeTimeoutMs", s.CloseTimeoutMs}} {
		if t.v < 0 || t.v > MaxTimeoutMs {
			return fmt.Errorf("来源 %s：%s 必须在 0 或 1–%d 毫秒之间", name, t.label, MaxTimeoutMs)
		}
	}
	if len(s.EnabledTools) > MaxEnabledTools {
		return fmt.Errorf("来源 %s：勾选的工具超过上限 %d 个", name, MaxEnabledTools)
	}
	seen := map[string]bool{}
	for _, tool := range s.EnabledTools {
		if strings.TrimSpace(tool) == "" {
			return fmt.Errorf("来源 %s：勾选的工具名不能为空", name)
		}
		if !RawToolNameRule.MatchString(tool) {
			return fmt.Errorf("来源 %s：工具名 %q 不合法", name, tool)
		}
		if seen[tool] {
			return fmt.Errorf("来源 %s：工具 %q 重复勾选", name, tool)
		}
		seen[tool] = true
	}

	switch strings.ToLower(strings.TrimSpace(s.Transport)) {
	case TransportStdio:
		if strings.TrimSpace(s.Command) == "" {
			return fmt.Errorf("来源 %s：缺少启动命令", name)
		}
		if len(s.Args) > MaxArgs {
			return fmt.Errorf("来源 %s：参数个数超过上限 %d", name, MaxArgs)
		}
	case TransportHTTP:
		if strings.TrimSpace(s.URL) == "" {
			return fmt.Errorf("来源 %s：缺少 MCP 端点 URL", name)
		}
		if !isAllowedRemoteURL(s.URL) {
			return fmt.Errorf("来源 %s：远程来源只支持 https（本机 127.0.0.1/localhost 可用 http）", name)
		}
		if s.Auth != nil {
			switch s.Auth.Kind {
			case AuthNone:
			case AuthBearer, AuthOAuth:
				if s.Auth.TokenRef != "" && !IsKeyRef(s.Auth.TokenRef) {
					return fmt.Errorf("来源 %s：鉴权凭据必须是 dpapi:<id> 引用（不允许明文令牌）", name)
				}
				// ClientID 是明文元数据（CIMD 的 URL / DCR 的 id），校验 https 口径；
				// 允许为空（未授权过）。ExpiresAt 为 0（未知）或未来时间都合法。
				if s.Auth.ClientMetadataURL != "" {
					if err := validateAuthMetadataURL(name, s.Auth.ClientMetadataURL); err != nil {
						return err
					}
				}
				if s.Auth.ClientID != "" && looksLikeURL(s.Auth.ClientID) {
					if err := validateAuthMetadataURL(name, s.Auth.ClientID); err != nil {
						return err
					}
				}
			default:
				return fmt.Errorf("来源 %s：未知鉴权方式 %q", name, s.Auth.Kind)
			}
		}
	default:
		return fmt.Errorf("来源 %s：transport 必须是 stdio 或 http", name)
	}
	return nil
}

// isAllowedRemoteURL 远程来源的 URL 白名单：https 一律允许；http 只允许本机回环。
//
// 必须用 url.Parse 精确比对 Host（评审 P0.1-1）：前缀匹配会把
// http://127.0.0.1.evil.com/mcp、http://localhost@evil.com、http://127.0.0.1@evil.com
// 全部放行——userinfo 与子域都能骗过 HasPrefix。
func isAllowedRemoteURL(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return false
	}
	if parsed.User != nil {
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
		return false
	default:
		return false
	}
}

// looksLikeURL 宽松判断一个字符串是不是 URL（以 http:// 或 https:// 开头）。
// 用于 ClientID：CIMD 的 client_id 是 URL、DCR 的不是，只有前者需要 https 校验。
func looksLikeURL(s string) bool {
	l := strings.ToLower(strings.TrimSpace(s))
	return strings.HasPrefix(l, "https://") || strings.HasPrefix(l, "http://")
}

// validateAuthMetadataURL OAuth 客户端元数据文档 URL 只允许 https（回环例外）：
// 授权服务器会直接抓取这个地址读客户端身份，非 https 可被中间人篡改。
func validateAuthMetadataURL(sourceName, raw string) error {
	if !isAllowedRemoteURL(raw) {
		return fmt.Errorf("来源 %s：客户端元数据 URL 只支持 https（本机 127.0.0.1/localhost 可用 http）：%s", sourceName, raw)
	}
	return nil
}

func validateBinding(key string, b CapabilityBinding, sources map[string]Source, providers map[string]BuiltinProvider) error {
	label := CapabilityLabels[key]
	if label == "" {
		label = key
	}
	switch b.Mode {
	case ModeOff:
		return nil
	case ModeBuiltin:
		builtin := strings.ToLower(strings.TrimSpace(b.Builtin))
		if builtin != BuiltinDeepSeek && key != "search" && key != "fetch" {
			return fmt.Errorf("「%s」不支持内置来源", label)
		}
		if builtin == BuiltinDeepSeek {
			if strings.TrimSpace(b.ProviderID) == "" {
				return fmt.Errorf("「%s」选了 DeepSeek 但未指定账号", label)
			}
			provider, ok := providers[b.ProviderID]
			if !ok {
				return fmt.Errorf("「%s」绑定的 DeepSeek 账号 %s 不存在", label, b.ProviderID)
			}
			if !provider.Enabled {
				return fmt.Errorf("「%s」绑定的 DeepSeek 账号 %s 已停用", label, b.ProviderID)
			}
		}
		return nil
	case ModeSource:
		src, ok := sources[b.SourceID]
		if !ok {
			return fmt.Errorf("「%s」绑定的工具来源 %s 不存在", label, b.SourceID)
		}
		if !RawToolNameRule.MatchString(strings.TrimSpace(b.Tool)) {
			return fmt.Errorf("「%s」绑定的工具名 %q 不合法", label, b.Tool)
		}
		if !sourceHasTool(src, strings.TrimSpace(b.Tool)) {
			return fmt.Errorf("「%s」绑定的工具 %q 未在来源 %s 里勾选", label, b.Tool, b.SourceID)
		}
		return nil
	default:
		return fmt.Errorf("「%s」的来源模式 %q 不合法（builtin / source / off）", label, b.Mode)
	}
}

// ---------------------------------------------------------------------------
// 读写
// ---------------------------------------------------------------------------

var ErrCorrupt = errors.New("外部工具配置损坏")

// Read 读取 tools.json；文件不存在返回 Default（不报错）。损坏/超限返回 ErrCorrupt 包装，
// 由调用方决定是否展示与覆盖——绝不自动重写成空配置（那会洗掉用户手写内容）。
func Read(path string) (Config, error) {
	if strings.TrimSpace(path) == "" {
		return Config{}, errors.New("无法定位外部工具配置目录")
	}
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return Default(), nil
		}
		return Config{}, err
	}
	if info.Size() > FileMax {
		return Config{}, fmt.Errorf("%w：文件超过 %d KB", ErrCorrupt, FileMax/1024)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	if err := checkDuplicateKeys(raw); err != nil {
		return Config{}, err
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return Config{}, fmt.Errorf("%w：解析失败：%w", ErrCorrupt, err)
	}
	if cfg.Version != 0 && cfg.Version != Version {
		return Config{}, fmt.Errorf("%w：版本不支持：%d", ErrCorrupt, cfg.Version)
	}
	return Normalize(cfg), nil
}

// Write 校验后原子写入（0600）。
//
// 写路径必须「严格」：先拿到归一化的丢弃清单，有任何条目被丢弃就报错，
// 而不是像读路径那样静默丢弃（评审 P0.1-7）。字段超长仍按截断处理（与 v1 一致）。
func Write(path string, cfg Config) error {
	if strings.TrimSpace(path) == "" {
		return errors.New("无法定位外部工具配置目录")
	}
	if cfg.Version == 0 {
		cfg.Version = Version
	}
	normalized, dropped := NormalizeReport(cfg)
	if len(dropped) > 0 {
		return fmt.Errorf("配置未保存：%s", strings.Join(dropped, "；"))
	}
	if err := Validate(normalized); err != nil {
		return err
	}
	data, err := json.MarshalIndent(normalized, "", "  ")
	if err != nil {
		return err
	}
	if len(data) > FileMax {
		return fmt.Errorf("外部工具配置超过 %d KB", FileMax/1024)
	}
	return atomfile.WriteFileAtomicMode(path, data, 0o600)
}

// checkDuplicateKeys 拒绝含重复键的 JSON（encoding/json 对重复键静默后者覆盖，
// 手写配置复制粘贴漏改键名会被吞掉）。与 v1 mcp.json 的检查同源。
func checkDuplicateKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("%w：不是合法 JSON：%w", ErrCorrupt, err)
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		return fmt.Errorf("%w：顶层必须是 JSON 对象", ErrCorrupt)
	}
	if err := scanObject(dec); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return fmt.Errorf("%w：顶层之后有多余内容", ErrCorrupt)
	}
	return nil
}

func scanObject(dec *json.Decoder) error {
	seen := map[string]bool{}
	for {
		tok, err := dec.Token()
		if err != nil {
			return fmt.Errorf("%w：%w", ErrCorrupt, err)
		}
		if d, ok := tok.(json.Delim); ok {
			if d == '}' {
				return nil
			}
			return fmt.Errorf("%w：意外的分隔符 %v", ErrCorrupt, d)
		}
		key, ok := tok.(string)
		if !ok {
			return fmt.Errorf("%w：键不是字符串", ErrCorrupt)
		}
		if seen[key] {
			return fmt.Errorf("%w：重复键 %q（后者会静默覆盖前者）", ErrCorrupt, key)
		}
		seen[key] = true
		if err := scanValue(dec); err != nil {
			return err
		}
	}
}

func scanValue(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	switch d, ok := tok.(json.Delim); {
	case !ok:
		return nil
	case d == '{':
		return scanObject(dec)
	case d == '[':
		return scanArray(dec)
	default:
		return fmt.Errorf("%w：意外的分隔符 %v", ErrCorrupt, d)
	}
}

func scanArray(dec *json.Decoder) error {
	for {
		tok, err := dec.Token()
		if err != nil {
			return err
		}
		d, ok := tok.(json.Delim)
		if !ok {
			continue
		}
		switch d {
		case ']':
			return nil
		case '{':
			if err := scanObject(dec); err != nil {
				return err
			}
		case '[':
			if err := scanArray(dec); err != nil {
				return err
			}
		default:
			return fmt.Errorf("%w：意外的分隔符 %v", ErrCorrupt, d)
		}
	}
}

// ---------------------------------------------------------------------------
// 增量补丁（双窗口安全）
// ---------------------------------------------------------------------------

// Patch 增量补丁：只携带本次改动的条目，其余原样保留。
// 与 v1 external-tools 的 ConfigPatch 同一语义：来源按名字 upsert、删除按名字列出、
// 能力绑定按能力键覆盖、标量字段显式指针才覆盖。
type Patch struct {
	Sources          map[string]Source            `json:"sources,omitempty"`
	DeletedSourceIDs []string                     `json:"deletedSourceIds,omitempty"`
	Capabilities     map[string]CapabilityBinding `json:"capabilities,omitempty"`
	BuiltinProviders map[string]BuiltinProvider   `json:"builtinProviders,omitempty"`
	DeletedProviderIDs []string                   `json:"deletedProviderIds,omitempty"`
	SearchCount      *int                         `json:"searchCount,omitempty"`
	Enabled          *bool                        `json:"enabled,omitempty"`
	BridgeMailboxEnabled *bool                    `json:"bridgeMailboxEnabled,omitempty"`
}

// ApplyPatch 把补丁应用到已归一化配置上（纯函数）。同名来源在删除与更新列表并存视为冲突。
func ApplyPatch(base Config, patch Patch) (Config, error) {
	out := Normalize(base)

	deleted := make(map[string]bool, len(patch.DeletedSourceIDs))
	for _, id := range patch.DeletedSourceIDs {
		if id = strings.TrimSpace(id); id != "" {
			deleted[id] = true
		}
	}
	for name := range patch.Sources {
		if deleted[name] {
			return Config{}, fmt.Errorf("补丁冲突：来源 %s 同时出现在删除列表与更新列表中", name)
		}
	}
	for id := range patch.BuiltinProviders {
		for _, del := range patch.DeletedProviderIDs {
			if strings.TrimSpace(del) == id {
				return Config{}, fmt.Errorf("补丁冲突：内置提供方 %s 同时出现在删除列表与更新列表中", id)
			}
		}
	}

	for name := range deleted {
		delete(out.Sources, name)
		for _, key := range CapabilityKeys {
			if out.Capabilities[key].Mode == ModeSource && out.Capabilities[key].SourceID == name {
				out.Capabilities[key] = CapabilityBinding{Mode: ModeOff}
			}
		}
	}
	for name, src := range patch.Sources {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if _, exists := out.Sources[name]; !exists && src.Tombstone {
			return Config{}, fmt.Errorf("来源「%s」已被删除，请刷新页面后重试（不自动复活）", name)
		}
		src.Tombstone = false
		out.Sources[name] = src
	}
	for _, id := range patch.DeletedProviderIDs {
		id = strings.TrimSpace(id)
		delete(out.BuiltinProviders, id)
		for _, key := range CapabilityKeys {
			if out.Capabilities[key].Mode == ModeBuiltin &&
				out.Capabilities[key].Builtin == BuiltinDeepSeek &&
				out.Capabilities[key].ProviderID == id {
				out.Capabilities[key] = CapabilityBinding{Mode: ModeOff}
			}
		}
	}
	for id, provider := range patch.BuiltinProviders {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if provider.ID == "" {
			provider.ID = id
		}
		existing, exists := out.BuiltinProviders[id]
		if !exists && provider.Tombstone {
			return Config{}, fmt.Errorf("内置提供方「%s」已被删除，请刷新页面后重试（不自动复活）", id)
		}
		// KeyRef 留空 = 保持原值（前端掩码视图拿不到引用，清空走删除或重新填 Key）。
		if strings.TrimSpace(provider.KeyRef) == "" && exists {
			provider.KeyRef = existing.KeyRef
		}
		provider.Tombstone = false
		out.BuiltinProviders[id] = provider
	}
	for key, binding := range patch.Capabilities {
		key = strings.ToLower(strings.TrimSpace(key))
		if _, known := CapabilityLabels[key]; known {
			out.Capabilities[key] = binding
		}
	}
	if patch.SearchCount != nil {
		out.SearchCount = *patch.SearchCount
	}
	if patch.Enabled != nil {
		out.Enabled = patch.Enabled
	}
	if patch.BridgeMailboxEnabled != nil {
		out.BridgeMailboxEnabled = *patch.BridgeMailboxEnabled
	}
	return Normalize(out), nil
}

// ModeOf 返回某能力的归一化来源（未配置 = off）。
func (c Config) ModeOf(capability string) string {
	key := strings.ToLower(strings.TrimSpace(capability))
	if item, ok := Normalize(c).Capabilities[key]; ok {
		return item.Mode
	}
	return ModeOff
}

// SourceOf 返回某能力绑定的来源与其工具（mode != source 时返回 false）。
func (c Config) SourceOf(capability string) (string, Source, string, bool) {
	key := strings.ToLower(strings.TrimSpace(capability))
	cfg := Normalize(c)
	binding, ok := cfg.Capabilities[key]
	if !ok || binding.Mode != ModeSource {
		return "", Source{}, "", false
	}
	src, ok := cfg.Sources[binding.SourceID]
	if !ok {
		return "", Source{}, "", false
	}
	return binding.SourceID, src, binding.Tool, true
}

// Timeouts 返回三个超时的有效值（0 用默认值）。
func (s Source) Timeouts() (startup, call, close time.Duration) {
	startup = 30 * time.Second
	if s.StartupTimeoutMs > 0 {
		startup = time.Duration(s.StartupTimeoutMs) * time.Millisecond
	}
	call = 60 * time.Second
	if s.CallTimeoutMs > 0 {
		call = time.Duration(s.CallTimeoutMs) * time.Millisecond
	}
	close = 5 * time.Second
	if s.CloseTimeoutMs > 0 {
		close = time.Duration(s.CloseTimeoutMs) * time.Millisecond
	}
	return startup, call, close
}

// ---------------------------------------------------------------------------
// 前端载荷解析（JSON 文本 → 结构，带可读错误）
// ---------------------------------------------------------------------------

// ParseConfig 解析前端发来的整份配置 JSON（预检用，不落盘）。
func ParseConfig(text string) (Config, error) {
	var cfg Config
	if strings.TrimSpace(text) == "" {
		return Config{}, errors.New("配置内容为空")
	}
	if err := json.Unmarshal([]byte(text), &cfg); err != nil {
		return Config{}, fmt.Errorf("配置不是合法 JSON：%w", err)
	}
	return cfg, nil
}

// ParsePatch 解析前端发来的增量补丁 JSON。
func ParsePatch(text string) (Patch, error) {
	var patch Patch
	if strings.TrimSpace(text) == "" {
		return Patch{}, errors.New("补丁内容为空")
	}
	if err := json.Unmarshal([]byte(text), &patch); err != nil {
		return Patch{}, fmt.Errorf("补丁不是合法 JSON：%w", err)
	}
	return patch, nil
}
