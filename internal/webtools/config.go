// config.go：外部工具配置（external-tools.json）的结构、默认值与归一化。
// 文件位置由根目录壳注入（应用数据目录）；本包只负责解析、校验与原子落盘。
//
// 服务提供商可配置多家（providers[]，形态对齐模型多账号）：每家自带名称、
// 启用开关、基础地址与 API Key；能力选「服务提供商」时再按 providerId 绑定
// 具体哪一家（capabilities[x].providerId）。旧版单份配置（enabled/baseUrl/
// apiKey）在 NormalizeConfig 时自动迁移成第一家并回填绑定，不丢 Key。
package webtools

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"datalens/internal/atomfile"
)

const (
	// DefaultProviderBaseURL 是服务提供商（DeepSeek 工具 API）的默认基础地址。
	DefaultProviderBaseURL = "https://api.deepseek.com/v1/tools"

	externalToolsFileMax = 256 << 10

	// maxProviders 服务提供商条数上限（配置里手写条目防膨胀）。
	maxProviders = 20
)

// 能力来源。builtin 仅 search / fetch 有效；其余能力写了也按 off 处理。
const (
	ModeBuiltin  = "builtin"
	ModeProvider = "provider"
	ModeMCP      = "mcp"
	ModeOff      = "off"
)

// CapabilityKeys 是五种能力的固定顺序（配置、设置页与前端来源矩阵共用）。
var CapabilityKeys = []string{"search", "fetch", "ocr", "tts", "asr"}

var capabilityLabels = map[string]string{
	"search": "网页搜索",
	"fetch":  "网页抓取",
	"ocr":    "OCR / 文件解析",
	"tts":    "语音合成",
	"asr":    "语音识别",
}

// Capability 单个能力的来源配置。ProviderID 仅 mode=provider 时有意义。
type Capability struct {
	Mode       string `json:"mode"`
	ProviderID string `json:"providerId,omitempty"`
}

// Provider 一家服务提供商（形态对齐模型账号条目）。APIKey 只在 Go 侧读写，
// 对前端永远掩码（MaskedConfig 只下发 apiKeySet）。
type Provider struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
	BaseURL string `json:"baseUrl"`
	APIKey  string `json:"apiKey"`
	// Tombstone 仅增量补丁的 upsert 条目使用：标记这是一次「更新已有条目」而非新建。
	// Go 侧 upsert 时若条目不存在且带 Tombstone，拒绝复活（返回错误），防止双窗口
	// 场景下已删条目被另一窗口的旧快照保存复活（Key 已随删除丢失，复活只剩空壳）。
	// 补丁 JSON 里叫 tombstone；不落盘到配置文件（NormalizeConfig 清零，SaveConfig
	// 写出的 providers 不带该字段）——墓碑只是请求级语义标记。
	Tombstone bool `json:"tombstone,omitempty"`
}

// Config external-tools.json 的完整结构。
//
// 旧字段 Enabled/BaseURL/APIKey 保留仅作迁移入口：LoadConfig 读到旧文件后
// NormalizeConfig 会把它们合成第一家 providers[0] 并清掉；新保存的文件不再
// 写这三个字段（omitempty）。前端 payload 也不再发它们。
type Config struct {
	Providers []Provider `json:"providers"`

	// 旧单份配置（迁移专用，归一化后清空）。
	Enabled bool   `json:"enabled,omitempty"`
	BaseURL string `json:"baseUrl,omitempty"`
	APIKey  string `json:"apiKey,omitempty"`

	SearchCount  int                   `json:"searchCount"`
	Capabilities map[string]Capability `json:"capabilities"`
	MCPBindings  map[string]string     `json:"mcpBindings"`
	// BridgeMailboxEnabled 是「跨 harness 会话桥接」的启用开关（默认关闭，真源在此）。
	BridgeMailboxEnabled bool `json:"bridgeMailboxEnabled"`
}

// DefaultConfig 返回默认配置：搜索/抓取内置，OCR/语音关闭，无服务提供商。
func DefaultConfig() Config {
	caps := make(map[string]Capability, len(CapabilityKeys))
	bindings := make(map[string]string, len(CapabilityKeys))
	for _, key := range CapabilityKeys {
		mode := ModeOff
		if key == "search" || key == "fetch" {
			mode = ModeBuiltin
		}
		caps[key] = Capability{Mode: mode}
		bindings[key] = ""
	}
	return Config{
		Providers:    []Provider{},
		SearchCount:  10,
		Capabilities: caps,
		MCPBindings:  bindings,
	}
}

// NewProviderID 生成一家服务提供商的稳定 id（配置内引用键，删除后不复用）。
func NewProviderID() string {
	buf := make([]byte, 6)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("p%x", time.Now().UnixNano()&0xffffffffff)
	}
	return "p" + hex.EncodeToString(buf)
}

// LegacyProviderID 是旧单份配置迁移条目的确定性 id。
//
// 归一化必须对同一输入给出同一输出（纯函数）：读路径（Load/Masked）与写路径
// （Save 时的合并）若各生成一枚随机 id，按 id 合并 Key 时对不上，旧 Key 会在
// 第一次保存时被静默清空落盘。故迁移条目与缺失/重复 id 的补位一律用由内容
// 位置决定的确定性 id（legacy / p-auto-<序号>），重新生成随机 id 只允许发生在
// 前端新建条目时（newProviderId），那时条目尚不存在于任何已落盘配置里。
const LegacyProviderID = "legacy"

// truncateRunes 按 rune 截断字符串（按字节切会切断多字节字符留下乱码）。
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

// normalizeProviders 归一化提供商列表：补 id、裁剪名称/地址/Key、去重 id。
// id 为空或重复时补确定性 id（p-auto-<条目序号>，序号取在原列表中的位置），
// 保证同一文件每次读出的 id 一致，绑定与按 id 合并 Key 才对得上。
func normalizeProviders(list []Provider) []Provider {
	out := make([]Provider, 0, len(list))
	seen := make(map[string]bool, len(list))
	for i, p := range list {
		if len(out) >= maxProviders {
			break
		}
		p.ID = strings.TrimSpace(p.ID)
		if p.ID == "" || seen[p.ID] {
			p.ID = fmt.Sprintf("p-auto-%d", i+1)
			for seen[p.ID] {
				p.ID += "x"
			}
		}
		seen[p.ID] = true
		p.Tombstone = false
		p.Name = truncateRunes(strings.TrimSpace(p.Name), 60)
		if p.Name == "" {
			p.Name = "服务提供商 " + p.ID
		}
		p.BaseURL = truncateRunes(strings.TrimSpace(p.BaseURL), 512)
		p.APIKey = strings.TrimSpace(p.APIKey)
		out = append(out, p)
	}
	return out
}

// NormalizeConfig 补默认值、裁剪越界值，并做旧单份配置 → providers[] 迁移。
// 未知能力与非法 mode 一律回到默认。
//
// 迁移规则（只在 providers 为空且旧字段有值时触发）：旧 enabled/baseUrl/apiKey
// 合成第一家「DeepSeek 默认」；能力里 mode=provider 且未绑 providerId 的回填
// 成这家。迁移后旧字段清空——下一次 SaveConfig 落盘即新形状。
func NormalizeConfig(cfg Config) Config {
	out := DefaultConfig()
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

	providers := normalizeProviders(cfg.Providers)
	legacy := len(providers) == 0 &&
		(cfg.Enabled || strings.TrimSpace(cfg.BaseURL) != "" || strings.TrimSpace(cfg.APIKey) != "")
	if legacy {
		providers = []Provider{{
			ID:      LegacyProviderID,
			Name:    "DeepSeek 默认",
			Enabled: cfg.Enabled,
			BaseURL: truncateRunes(strings.TrimSpace(cfg.BaseURL), 512),
			APIKey:  strings.TrimSpace(cfg.APIKey),
		}}
	} else if len(providers) > 0 && strings.TrimSpace(cfg.APIKey) != "" {
		// 混合形状（半迁移/手改文件）：providers 已存在但旧 apiKey 残留——
		// 并入第一家（仅当它尚无 Key），避免旧 Key 下一次保存时静默消失。
		if strings.TrimSpace(providers[0].APIKey) == "" {
			providers[0].APIKey = strings.TrimSpace(cfg.APIKey)
		}
	}
	out.Providers = providers

	known := make(map[string]bool, len(providers))
	for _, p := range providers {
		known[p.ID] = true
	}
	for _, key := range CapabilityKeys {
		raw, ok := cfg.Capabilities[key]
		if !ok {
			continue
		}
		mode := strings.ToLower(strings.TrimSpace(raw.Mode))
		allowed := mode == ModeOff || mode == ModeProvider || mode == ModeMCP
		if key == "search" || key == "fetch" {
			allowed = allowed || mode == ModeBuiltin
		}
		if !allowed {
			continue
		}
		cap := Capability{Mode: mode}
		if mode == ModeProvider {
			pid := strings.TrimSpace(raw.ProviderID)
			if pid != "" && known[pid] {
				cap.ProviderID = pid
			} else if legacy {
				// 旧配置没有绑定概念：mode=provider 的能力统一回填迁移条目。
				cap.ProviderID = providers[0].ID
			}
		}
		out.Capabilities[key] = cap
	}
	for _, key := range CapabilityKeys {
		if binding, ok := cfg.MCPBindings[key]; ok {
			out.MCPBindings[key] = truncateRunes(strings.TrimSpace(binding), 200)
		}
	}
	return out
}

// ErrConfigCorrupt 标记配置文件存在但解析失败（区别于 IO 错误）。
// 保存侧只允许对这一类错误「备份坏文件后覆盖修复」；IO 错误（读不到、权限）
// 一律中止保存——瞬时读失败若按默认配置覆盖，会把全部 Key 静默清空落盘。
var ErrConfigCorrupt = errors.New("外部工具配置损坏")

// LoadConfig 读取配置文件；文件不存在时返回默认配置。损坏的 JSON 返回
// ErrConfigCorrupt 包装的错误，由调用方决定是否覆盖。
func LoadConfig(path string) (Config, error) {
	if strings.TrimSpace(path) == "" {
		return Config{}, errors.New("无法定位外部工具配置目录")
	}
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return DefaultConfig(), nil
		}
		return Config{}, err
	}
	if info.Size() > externalToolsFileMax {
		return Config{}, fmt.Errorf("%w：文件超过 %d KB", ErrConfigCorrupt, externalToolsFileMax/1024)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return Config{}, fmt.Errorf("%w：解析失败：%w", ErrConfigCorrupt, err)
	}
	return NormalizeConfig(cfg), nil
}

// SaveConfig 归一化后原子写入（0600，与 ai-config.json 同口径）。
func SaveConfig(path string, cfg Config) error {
	if strings.TrimSpace(path) == "" {
		return errors.New("无法定位外部工具配置目录")
	}
	raw, err := json.MarshalIndent(NormalizeConfig(cfg), "", "  ")
	if err != nil {
		return err
	}
	return atomfile.WriteFileAtomicMode(path, raw, 0o600)
}

// MaskedConfig 返回给前端的配置视图：每家只报 apiKeySet，不回传任何 Key 明文。
func MaskedConfig(cfg Config) map[string]interface{} {
	cfg = NormalizeConfig(cfg)
	providers := make([]map[string]interface{}, 0, len(cfg.Providers))
	for _, p := range cfg.Providers {
		providers = append(providers, map[string]interface{}{
			"id":        p.ID,
			"name":      p.Name,
			"enabled":   p.Enabled,
			"baseUrl":   p.BaseURL,
			"apiKeySet": strings.TrimSpace(p.APIKey) != "",
		})
	}
	return map[string]interface{}{
		"providers":            providers,
		"bridgeMailboxEnabled": cfg.BridgeMailboxEnabled,
		"searchCount":          cfg.SearchCount,
		"capabilities":         cfg.Capabilities,
		"mcpBindings":          cfg.MCPBindings,
		"defaultBaseUrl":       DefaultProviderBaseURL,
	}
}

// ModeOf 返回某个能力的归一化来源。
func (c Config) ModeOf(capability string) string {
	cfg := NormalizeConfig(c)
	if item, ok := cfg.Capabilities[strings.ToLower(strings.TrimSpace(capability))]; ok {
		return item.Mode
	}
	return ModeOff
}

// ProviderByID 按 id 取一家提供商（归一化后查；不存在返回零值与 false）。
func (c Config) ProviderByID(id string) (Provider, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		return Provider{}, false
	}
	for _, p := range NormalizeConfig(c).Providers {
		if p.ID == id {
			return p, true
		}
	}
	return Provider{}, false
}

// ResolveProvider 解析某能力绑定的服务提供商：能力须选 provider 且 providerId
// 命中已配置条目。返回的 Provider 含明文 Key，仅供 Go 侧发请求用。
func (c Config) ResolveProvider(capability string) (Provider, bool) {
	cfg := NormalizeConfig(c)
	key := strings.ToLower(strings.TrimSpace(capability))
	capItem, ok := cfg.Capabilities[key]
	if !ok || capItem.Mode != ModeProvider {
		return Provider{}, false
	}
	for _, p := range cfg.Providers {
		if p.ID == capItem.ProviderID {
			return p, true
		}
	}
	return Provider{}, false
}

// ProviderReady 某家提供商是否可直接发请求（已启用且配了 Key）。
func (p Provider) ProviderReady() bool {
	return p.Enabled && strings.TrimSpace(p.APIKey) != ""
}

// ConfigPatch 增量补丁：只携带本次改动的那几项，其余配置原样保留。
//
// 为什么需要它：整份 payload 回写在双窗口下会互相覆盖——窗口 B 的快照里没有
// 窗口 A 刚新增的提供商时，B 的任意一次无关保存会把 A 的新条目整条删掉。
// 补丁按条目粒度应用（providers 按 id upsert、deletedProviderIds 删除、
// capabilities/mcpBindings 按能力键覆盖、标量字段显式指针才覆盖），双窗口
// 各改各的条目互不干扰。WebToolsConfigSave（整份）保留给旧后端回退路径。
type ConfigPatch struct {
	// Providers 本次新增/修改的条目（按 id upsert，已有条目原位替换、新条目追加到末尾）。
	// 每家 apiKey 留空表示保持原值（清空走 WebToolsConfigClearKey）。
	Providers []Provider `json:"providers,omitempty"`
	// DeletedProviderIDs 本次删除的条目 id；删除后绑定它的能力由归一化清掉 providerId。
	DeletedProviderIDs []string `json:"deletedProviderIds,omitempty"`
	// Capabilities 本次改动的能力来源（按能力键覆盖，键缺席 = 不动）。
	Capabilities map[string]Capability `json:"capabilities,omitempty"`
	// MCPBindings 本次改动的能力 MCP 绑定（按能力键覆盖）。
	MCPBindings map[string]string `json:"mcpBindings,omitempty"`
	// SearchCount 非 nil 才覆盖（指针区分「未改」与「改成 0」）。
	SearchCount *int `json:"searchCount,omitempty"`
	// BridgeMailboxEnabled 非 nil 才覆盖（前端一般不发此字段，桥接开关走专用链）。
	BridgeMailboxEnabled *bool `json:"bridgeMailboxEnabled,omitempty"`
}

// ApplyConfigPatch 把增量补丁应用到已归一化配置上（纯函数，不读写文件）。
// providers 按 id upsert：命中原位替换（apiKey 留空保持原值），未命中追加到末尾；
// deletedProviderIds 从列表移除；其余字段按补丁非 nil 项覆盖。结果再过一遍
// NormalizeConfig，保证补丁里的越界值（非法 mode、超长名称、悬空绑定）被收敛。
//
// 防复活（双窗口）：前端对「旧快照里存在、这次改动过的条目」发 Tombstone=true 的
// upsert（语义=更新已有条目）。若该条目已被另一窗口删除，ApplyConfigPatch 返回
// 错误拒绝整份补丁（不静默复活空壳条目——原 Key 已随删除丢失，复活只会留个
// 待配置的残条）。纯新建条目（旧快照里没有）不带 Tombstone，正常追加。
// 同一补丁里 deletedProviderIds 与 providers 同 id 并存视为冲突，拒绝整份补丁。
func ApplyConfigPatch(base Config, patch ConfigPatch) (Config, error) {
	out := NormalizeConfig(base)

	deleted := make(map[string]bool, len(patch.DeletedProviderIDs))
	for _, id := range patch.DeletedProviderIDs {
		if id = strings.TrimSpace(id); id != "" {
			deleted[id] = true
		}
	}
	for _, up := range patch.Providers {
		if deleted[strings.TrimSpace(up.ID)] {
			return Config{}, fmt.Errorf("补丁冲突：条目 %s 同时出现在删除列表与更新列表中", up.ID)
		}
	}

	if len(deleted) > 0 {
		kept := make([]Provider, 0, len(out.Providers))
		for _, p := range out.Providers {
			if !deleted[p.ID] {
				kept = append(kept, p)
			}
		}
		out.Providers = kept
	}

	for _, up := range patch.Providers {
		up.ID = strings.TrimSpace(up.ID)
		if up.ID == "" {
			continue
		}
		found := -1
		for i := range out.Providers {
			if out.Providers[i].ID == up.ID {
				found = i
				break
			}
		}
		if found >= 0 {
			// apiKey 留空 = 保持原值（前端掩码视图没有明文，清空走专用清除链）。
			if strings.TrimSpace(up.APIKey) == "" {
				up.APIKey = out.Providers[found].APIKey
			}
			up.Tombstone = false
			out.Providers[found] = up
		} else if up.Tombstone {
			return Config{}, fmt.Errorf("服务提供商「%s」已被删除，请刷新页面后重试（不自动复活）", up.ID)
		} else {
			up.Tombstone = false
			out.Providers = append(out.Providers, up)
		}
	}

	for key, capItem := range patch.Capabilities {
		key = strings.ToLower(strings.TrimSpace(key))
		if _, known := capabilityLabels[key]; known {
			out.Capabilities[key] = capItem
		}
	}
	for key, binding := range patch.MCPBindings {
		key = strings.ToLower(strings.TrimSpace(key))
		if _, known := capabilityLabels[key]; known {
			out.MCPBindings[key] = binding
		}
	}
	if patch.SearchCount != nil {
		out.SearchCount = *patch.SearchCount
	}
	if patch.BridgeMailboxEnabled != nil {
		out.BridgeMailboxEnabled = *patch.BridgeMailboxEnabled
	}
	return NormalizeConfig(out), nil
}

// RequireProvider 校验某能力确实选择了服务提供商、绑定条目存在且凭据就绪
// （工具执行侧硬拒绝兜底）。通过时返回解析出的提供商，调用方直接用它发请求。
func RequireProvider(cfg Config, capability string) (Provider, error) {
	key := strings.ToLower(strings.TrimSpace(capability))
	label := capabilityLabels[key]
	if label == "" {
		label = key
	}
	if cfg.ModeOf(key) != ModeProvider {
		return Provider{}, fmt.Errorf("「%s」的来源不是服务提供商（设置 → AI → 外部工具）", label)
	}
	provider, ok := cfg.ResolveProvider(key)
	if !ok {
		return Provider{}, fmt.Errorf("「%s」绑定的服务提供商不存在，请在外部工具页重新选择", label)
	}
	if !provider.Enabled {
		return Provider{}, fmt.Errorf("「%s」绑定的服务提供商「%s」未启用", label, provider.Name)
	}
	if strings.TrimSpace(provider.APIKey) == "" {
		return Provider{}, fmt.Errorf("「%s」绑定的服务提供商「%s」尚未填写 API Key", label, provider.Name)
	}
	return provider, nil
}
