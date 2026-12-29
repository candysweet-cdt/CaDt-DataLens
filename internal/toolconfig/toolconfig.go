// toolconfig.go：外部工具来源配置 v3（tools.json）——单一存储模型。
//
// v3 模型（方案 docs/unfinished-plans/external-tools-source-kinds.md）：
//
//	Source（工具来源，MCP 端点：stdio 或 Streamable HTTP）
//	Tool（来源提供的工具，公开名 mcp__<source>__<tool>）
//	CapabilitySlot（8 个能力槽：有序后端列表 + 自动回退开关）
//	Backend（后端二选一：内置实现 builtin / 某来源的某工具 {source,tool}）
//
// 与 v2 的差异：内置提供方（厂商账号）概念整体删除；能力槽从「单选绑定」升级为
// 「有序后端列表」，autoFallback 决定失败时是否沿列表往后切。单选与回退是同一结构的
// 两种模式，不是两套数据。本包不写迁移函数：读到旧版本文件返回 ErrVersion，由
// toolsettings 留档改名，绝不把旧配置解析成半成品。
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
	// Version 是 tools.json 的当前版本（方案文档里的 v5 形态）。
	Version = 3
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
	// MaxBackends 单个能力槽的后端条数上限。
	MaxBackends = 16
	// MinSlotTimeoutMs / MaxSlotTimeoutMs 能力槽超时（slot.timeoutMs）的合法区间：
	// 0 = 用该能力的默认值（真源在前端 externalSlotTimeoutMs），显式值不得小于 5 秒
	// （低于这个数几乎所有真实请求都会失败，属明显误配），上限与来源级 MaxTimeoutMs 同口径。
	MinSlotTimeoutMs = 5000
	MaxSlotTimeoutMs = MaxTimeoutMs
	// MaxRenameEntries / MaxExtraEntries 单个后端的字段映射 / 固定附加字段条数上限。
	MaxRenameEntries = 16
	MaxExtraEntries  = 16
)

// 传输类型。v2 起只认这两种：MCP 2026-07-28 规范里 stdio 与 Streamable HTTP 是仅有的
// 两种传输，HTTP+SSE（2024-11-05）已废弃，不再支持。
const (
	TransportStdio = "stdio"
	TransportHTTP  = "http"
)

// 内置实现标识（主程序自带代码）。
const (
	BuiltinBing        = "bing"         // 网页搜索：Bing RSS
	BuiltinFetcher     = "fetcher"      // 网页抓取：自写抓取
	BuiltinWebMTGoogle = "webmt-google" // 免费匿名机翻：Google gtx
	BuiltinWebMTBing   = "webmt-bing"   // 免费匿名机翻：Bing translator
)

// 鉴权方式（仅 http 传输有意义）。
const (
	AuthNone   = "none"
	AuthBearer = "bearer"
	AuthOAuth  = "oauth"
)

// CapabilityKeys 能力槽的固定顺序（配置、设置页与来源矩阵共用）。
// 档位只看槽：search/fetch/ocr/asr/translate 全档；tts/image/video 写档 + 非计划。
var CapabilityKeys = []string{"search", "fetch", "ocr", "asr", "translate", "tts", "image", "video"}

// CapabilityLabels 能力槽的中文名（错误文案与设置页共用）。
var CapabilityLabels = map[string]string{
	"search":    "网页搜索",
	"fetch":     "网页抓取",
	"ocr":       "OCR / 文件解析",
	"asr":       "语音识别",
	"translate": "文本翻译",
	"tts":       "语音合成",
	"image":     "图片生成",
	"video":     "视频生成",
}

var (
	// SourceNameRule 来源名：tools.json 的键、工具 namespace 的唯一来源。
	SourceNameRule = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	// RawToolNameRule 原始工具名（允许 context7.resolve-library-id 这类点号）。
	RawToolNameRule = regexp.MustCompile(`^[A-Za-z0-9_.:@/-]{1,128}$`)
	// BackendNameRule 后端标识：模型用 model 参数点名它，槽内唯一。
	BackendNameRule = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	// keyRefRule 凭据引用：只接受 dpapi:<id>，明文永远不会出现在配置里。
	keyRefRule = regexp.MustCompile(`^dpapi:[A-Za-z0-9._-]{1,64}$`)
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
// 与 v2 完全相同：v3 不改 sources 的任何字段。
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

	Enabled          *bool    `json:"enabled,omitempty"` // 缺省 = 启用
	StartupTimeoutMs int      `json:"startupTimeoutMs,omitempty"`
	CallTimeoutMs    int      `json:"callTimeoutMs,omitempty"`
	CloseTimeoutMs   int      `json:"closeTimeoutMs,omitempty"`
	EnabledTools     []string `json:"enabledTools"` // 显式勾选；空 = 一个都不给（安全默认）
	Notes            string   `json:"notes,omitempty"`
	// Tombstone 仅增量补丁的 upsert 条目使用：标记「这是更新已有来源」而非新建。
	// 条目已被另一窗口删除时拒绝复活（不落盘，Normalize 清零）。
	Tombstone bool `json:"tombstone,omitempty"`
}

// Backend 能力槽里的一个后端。二选一：
//
//	{source, tool}  某来源的某工具（公开名 mcp__<source>__<tool>）
//	{builtin}       主程序自带实现（当前只有 bing / fetcher）
//
// Name 是模型用 `model` 参数点名用的标识，槽内唯一。
// Rename 把规范入参名映射到远端工具字段名；Extra 是固定附加字段（字面量）。
// 不做模板：模板只存在于 HTTP 工具桥的配置层。
type Backend struct {
	Name    string            `json:"name"`
	Source  string            `json:"source,omitempty"`
	Tool    string            `json:"tool,omitempty"`
	Builtin string            `json:"builtin,omitempty"`
	Rename  map[string]string `json:"rename,omitempty"`
	Extra   map[string]any    `json:"extra,omitempty"`
	// SystemProxy 仅内置搜索（bing）使用：true = 系统代理优先（直连兜底）；
	// 缺省 / false = 直连优先（代理兜底）——代理出口会让结果语言跟着代理节点地区走。
	SystemProxy bool `json:"systemProxy,omitempty"`
}

// CapabilitySlot 一个能力槽：有序后端列表 + 自动回退开关。
//
//	autoFallback=false（默认）→ 单选模式：列表只用于 model 点名；不传用第一个可用后端；
//	                           失败直接报错，不切下一个。
//	autoFallback=true 且列表 ≥2 → 回退模式：失败沿列表从当前位置往后切，每个后端最多一次。
//
// 空列表 = 关闭（工具不下发）。
//
// TimeoutMs 是该能力的调用超时（毫秒）：0 = 用前端按能力给的默认值，显式值
// 夹在 MinSlotTimeoutMs–MaxSlotTimeoutMs。它只收紧、不放宽——MCP 来源自己的
// callTimeoutMs 仍可能更早到期（两者取更早者）。
type CapabilitySlot struct {
	AutoFallback bool      `json:"autoFallback"`
	TimeoutMs    int       `json:"timeoutMs,omitempty"`
	Backends     []Backend `json:"backends"`
}

// DesktopGo 内置桌面执行器的开关与工具勾选。程序路径每次按宿主位置解析，不存。
// Selected 只在 tools.json 里留着用户自备的 windows 来源时才有区别：true 表示内置执行器
// 接管这个名字。它原本是 Python / Go 二选一的标记；Python 执行器移除后，没有自备来源的
// 配置读取时一律折算成 true（toolsettings.Reader.desktopPreference），字段只为兼容旧配置保留。
type DesktopGo struct {
	Selected     bool     `json:"selected"`
	Enabled      bool     `json:"enabled"`
	EnabledTools []string `json:"enabledTools"`
	// Overlay 是控制反馈层（屏幕边框 / 虚拟光标 / 涟漪 / 顶部提示）开关。
	// 缺省（nil）= 开启；显式 false 时控制期间不显示任何叠加层。
	Overlay *bool `json:"overlay,omitempty"`
}

// Config tools.json 的完整结构。
type Config struct {
	DesktopGo    *DesktopGo                `json:"desktopGo,omitempty"`
	Version      int                       `json:"version"`
	Enabled      *bool                     `json:"enabled,omitempty"` // MCP 客户端总开关：缺省 = 启用
	Sources      map[string]Source         `json:"sources"`
	Capabilities map[string]CapabilitySlot `json:"capabilities"`

	SearchCount          int  `json:"searchCount"`
	BridgeMailboxEnabled bool `json:"bridgeMailboxEnabled"`
}

// Default 返回默认配置：搜索/抓取走内置，其余能力关闭，无来源。
func Default() Config {
	caps := make(map[string]CapabilitySlot, len(CapabilityKeys))
	for _, key := range CapabilityKeys {
		caps[key] = CapabilitySlot{Backends: []Backend{}}
	}
	caps["search"] = CapabilitySlot{Backends: []Backend{{Name: BuiltinBing, Builtin: BuiltinBing}}}
	caps["fetch"] = CapabilitySlot{Backends: []Backend{{Name: BuiltinFetcher, Builtin: BuiltinFetcher}}}
	return Config{
		Version:      Version,
		Sources:      map[string]Source{},
		Capabilities: caps,
		SearchCount:  10,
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
	out.Enabled = cfg.Enabled
	out.BridgeMailboxEnabled = cfg.BridgeMailboxEnabled
	if cfg.DesktopGo != nil {
		pref := *cfg.DesktopGo
		pref.EnabledTools = append([]string(nil), pref.EnabledTools...)
		out.DesktopGo = &pref
	}
	if cfg.SearchCount > 0 {
		out.SearchCount = cfg.SearchCount
	}
	if out.SearchCount < 1 {
		out.SearchCount = 1
	}
	if out.SearchCount > 50 {
		out.SearchCount = 50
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
		out.Capabilities[key] = normalizeSlotWithSources(key, raw, out.Sources)
		for _, item := range slotDropReport(key, raw, out.Sources) {
			dropped = append(dropped, item)
		}
	}
	return out, dropped
}

// slotDropReport 与 normalizeSlot 走同一判定，产出「被丢弃的后端」清单（写路径严格口径）。
func slotDropReport(key string, raw CapabilitySlot, sources map[string]Source) []string {
	var out []string
	seen := map[string]bool{}
	for i, item := range raw.Backends {
		_, reason := normalizeBackend(key, item, sources)
		if reason == "" {
			name := trimRunes(item.Name, 32)
			if seen[name] {
				reason = fmt.Sprintf("后端名 %q 在槽内重复", name)
			}
			seen[name] = true
		}
		if reason != "" {
			out = append(out, fmt.Sprintf("能力「%s」的第 %d 个后端未保存：%s", capabilityLabel(key), i+1, reason))
		}
	}
	if len(raw.Backends) > MaxBackends {
		out = append(out, fmt.Sprintf("能力「%s」的后端超过上限 %d 个", capabilityLabel(key), MaxBackends))
	}
	return out
}

func capabilityLabel(key string) string {
	if label := CapabilityLabels[key]; label != "" {
		return label
	}
	return key
}

// normalizeSlotWithSources 归一能力槽（需要来源表校验工具勾选）。
func normalizeSlotWithSources(key string, raw CapabilitySlot, sources map[string]Source) CapabilitySlot {
	out := CapabilitySlot{
		AutoFallback: raw.AutoFallback,
		TimeoutMs:    clampSlotTimeout(raw.TimeoutMs),
		Backends:     make([]Backend, 0, len(raw.Backends)),
	}
	seen := map[string]bool{}
	for _, item := range raw.Backends {
		if len(out.Backends) >= MaxBackends {
			break
		}
		backend, reason := normalizeBackend(key, item, sources)
		if reason != "" {
			continue
		}
		if seen[backend.Name] {
			continue
		}
		seen[backend.Name] = true
		out.Backends = append(out.Backends, backend)
	}
	return out
}

// clampSlotTimeout 把能力槽超时夹进合法区间：0 保持 0（= 用该能力默认值），
// 非 0 一律夹到 MinSlotTimeoutMs–MaxSlotTimeoutMs（读路径宽容，写路径由 Validate 拒绝）。
func clampSlotTimeout(ms int) int {
	if ms <= 0 {
		return 0
	}
	if ms < MinSlotTimeoutMs {
		return MinSlotTimeoutMs
	}
	if ms > MaxSlotTimeoutMs {
		return MaxSlotTimeoutMs
	}
	return ms
}

// normalizeBackend 归一单个后端，返回丢弃原因（空 = 合法）。
func normalizeBackend(key string, raw Backend, sources map[string]Source) (Backend, string) {
	name := trimRunes(raw.Name, 32)
	if name == "" {
		return Backend{}, "name 为空"
	}
	if !BackendNameRule.MatchString(name) {
		return Backend{}, fmt.Sprintf("name %q 不合法（只允许字母数字下划线连字符，最长 32）", name)
	}
	builtin := strings.ToLower(strings.TrimSpace(raw.Builtin))
	source := strings.TrimSpace(raw.Source)
	tool := strings.TrimSpace(raw.Tool)
	if builtin != "" && (source != "" || tool != "") {
		return Backend{}, "source/tool 与 builtin 只能二选一"
	}
	if builtin != "" {
		if !builtinAppliesTo(key, builtin) {
			return Backend{}, fmt.Sprintf("内置实现 %q 不适用于「%s」", builtin, capabilityLabel(key))
		}
		return Backend{Name: name, Builtin: builtin, Rename: normalizeRename(raw.Rename), Extra: normalizeExtra(raw.Extra),
			SystemProxy: builtin == BuiltinBing && raw.SystemProxy}, ""
	}
	if source == "" || tool == "" {
		return Backend{}, "缺少 source 或 tool"
	}
	if !RawToolNameRule.MatchString(tool) {
		return Backend{}, fmt.Sprintf("工具名 %q 不合法", tool)
	}
	// 读 nil map 是安全的（视为空来源表）：校验路径必须把悬空来源判出来。
	src, ok := sources[source]
	if !ok {
		return Backend{}, fmt.Sprintf("工具来源 %q 不存在", source)
	}
	if !sourceHasTool(src, tool) {
		return Backend{}, fmt.Sprintf("工具 %q 未在来源 %q 里勾选", tool, source)
	}
	return Backend{Name: name, Source: source, Tool: tool, Rename: normalizeRename(raw.Rename), Extra: normalizeExtra(raw.Extra)}, ""
}

func builtinAppliesTo(key, builtin string) bool {
	switch builtin {
	case BuiltinBing:
		return key == "search"
	case BuiltinFetcher:
		return key == "fetch"
	case BuiltinWebMTGoogle, BuiltinWebMTBing:
		return key == "translate"
	default:
		return false
	}
}

func normalizeRename(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	keys := make([]string, 0, len(in))
	for key := range in {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make(map[string]string, len(keys))
	for _, key := range keys {
		if len(out) >= MaxRenameEntries {
			break
		}
		from := trimRunes(key, 64)
		to := trimRunes(in[key], 128)
		if from == "" || to == "" {
			continue
		}
		out[from] = to
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func normalizeExtra(in map[string]any) map[string]any {
	if len(in) == 0 {
		return nil
	}
	keys := make([]string, 0, len(in))
	for key := range in {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make(map[string]any, len(keys))
	for _, key := range keys {
		if len(out) >= MaxExtraEntries {
			break
		}
		k := trimRunes(key, 64)
		if k == "" {
			continue
		}
		value := in[key]
		data, err := json.Marshal(value)
		if err != nil || len(data) > 4096 {
			continue
		}
		out[k] = value
	}
	if len(out) == 0 {
		return nil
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

// sourceHasTool 某来源是否勾选了该工具。只认 enabledTools：与执行侧「未勾选即不可见」同口径。
func sourceHasTool(src Source, tool string) bool {
	for _, item := range src.EnabledTools {
		if item == tool {
			return true
		}
	}
	return false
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
		slot, ok := cfg.Capabilities[key]
		if !ok {
			continue
		}
		if err := validateSlot(key, slot, cfg.Sources); err != nil {
			return err
		}
	}
	// 0 = 用默认（10）；显式值必须在 1–50。
	if cfg.SearchCount < 0 || cfg.SearchCount > 50 {
		return fmt.Errorf("每次搜索结果数必须在 0（用默认）或 1–50 之间")
	}
	return nil
}

func validateSlot(key string, slot CapabilitySlot, sources map[string]Source) error {
	label := capabilityLabel(key)
	// 0 = 用默认；显式值必须落在合法区间（写路径严格，不做静默夹取）。
	if slot.TimeoutMs != 0 && (slot.TimeoutMs < MinSlotTimeoutMs || slot.TimeoutMs > MaxSlotTimeoutMs) {
		return fmt.Errorf("「%s」的超时必须在 0（用默认）或 %d–%d 毫秒之间", label, MinSlotTimeoutMs, MaxSlotTimeoutMs)
	}
	if len(slot.Backends) > MaxBackends {
		return fmt.Errorf("「%s」的后端超过上限 %d 个", label, MaxBackends)
	}
	seen := map[string]bool{}
	for i, item := range slot.Backends {
		backend, reason := normalizeBackend(key, item, sources)
		if reason != "" {
			return fmt.Errorf("「%s」的第 %d 个后端不合法：%s", label, i+1, reason)
		}
		if seen[backend.Name] {
			return fmt.Errorf("「%s」的后端名 %q 重复", label, backend.Name)
		}
		seen[backend.Name] = true
	}
	if slot.AutoFallback && len(slot.Backends) == 1 {
		// 单后端时回退开关无意义，但不是错误（UI 置灰；接口仍接受）。
		return nil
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

// ---------------------------------------------------------------------------
// 读写
// ---------------------------------------------------------------------------

var (
	// ErrCorrupt 文件损坏 / 不是合法 JSON / 含重复键。
	ErrCorrupt = errors.New("外部工具配置损坏")
	// ErrVersion 文件是旧版本（v2 或旧形状）：调用方应留档改名后按默认配置启动，
	// 不得把旧配置解析成半成品（v3 不写迁移函数）。
	ErrVersion = errors.New("外部工具配置为旧版本")
)

// Read 读取 tools.json；文件不存在返回 Default（不报错）。损坏/超限返回 ErrCorrupt 包装，
// 旧版本返回 ErrVersion 包装。调用方决定是否展示与覆盖——绝不自动重写成空配置。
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
		return Config{}, fmt.Errorf("%w：版本 %d", ErrVersion, cfg.Version)
	}
	if looksLegacyShape(raw) {
		return Config{}, fmt.Errorf("%w：检测到旧版形状（builtinProviders / mode / providerId）", ErrVersion)
	}
	return Normalize(cfg), nil
}

// looksLegacyShape 识别 v2 的残留形状：顶层 builtinProviders，或任一能力槽带 mode / providerId。
// 版本号是主判据；这段兜底防「手改版本号但内容还是旧的」被静默归一成空配置。
func looksLegacyShape(raw []byte) bool {
	var probe struct {
		BuiltinProviders json.RawMessage                       `json:"builtinProviders"`
		Capabilities     map[string]map[string]json.RawMessage `json:"capabilities"`
	}
	if json.Unmarshal(raw, &probe) != nil {
		return false
	}
	if s := strings.TrimSpace(string(probe.BuiltinProviders)); s != "" && s != "null" && s != "{}" {
		return true
	}
	for _, slot := range probe.Capabilities {
		if _, ok := slot["mode"]; ok {
			return true
		}
		if _, ok := slot["providerId"]; ok {
			return true
		}
	}
	return false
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
// 来源按名字 upsert、删除按名字列出、能力槽按能力键整槽覆盖、
// 标量字段显式指针才覆盖。
type Patch struct {
	Sources              map[string]Source         `json:"sources,omitempty"`
	DeletedSourceIDs     []string                  `json:"deletedSourceIds,omitempty"`
	Capabilities         map[string]CapabilitySlot `json:"capabilities,omitempty"`
	SearchCount          *int                      `json:"searchCount,omitempty"`
	Enabled              *bool                     `json:"enabled,omitempty"`
	BridgeMailboxEnabled *bool                     `json:"bridgeMailboxEnabled,omitempty"`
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

	for name := range deleted {
		delete(out.Sources, name)
		// 删除来源时裁掉引用它的后端；槽里其余后端保留（v2 是整槽回退 off，v3 只去悬空项）。
		for _, key := range CapabilityKeys {
			slot := out.Capabilities[key]
			kept := make([]Backend, 0, len(slot.Backends))
			for _, backend := range slot.Backends {
				if backend.Source != name {
					kept = append(kept, backend)
				}
			}
			slot.Backends = kept
			out.Capabilities[key] = slot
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
	for key, slot := range patch.Capabilities {
		key = strings.ToLower(strings.TrimSpace(key))
		if _, known := CapabilityLabels[key]; known {
			out.Capabilities[key] = slot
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
	// 补丁路径同样严格：坏后端 / 悬空引用要报错，而不是静默丢弃（否则 AI 的
	// set_capability_backends 会空跑并回报成功）。
	normalized, dropped := NormalizeReport(out)
	if len(dropped) > 0 {
		return Config{}, fmt.Errorf("补丁未保存：%s", strings.Join(dropped, "；"))
	}
	return normalized, nil
}

// BackendsOf 返回某能力槽的归一化后端列表（未配置返回空）。
func (c Config) BackendsOf(capability string) []Backend {
	key := strings.ToLower(strings.TrimSpace(capability))
	slot, ok := Normalize(c).Capabilities[key]
	if !ok {
		return nil
	}
	return slot.Backends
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
