// presets.go：随 exe 分发的桥预设目录（纯数据，不是代码分支）。
//
// 单一真源是 presets/catalog.json：一个文件装全部平台（id / name / group / hidden +
// 完整桥配置）。远端 cadt-datalens-data/preset-catalog 的同名文件可在设置页同步并覆盖内置
// （拉取 / 校验 / 落盘在 internal/presetcatalog，合并见 internal/toolsettings）。
//
// 核心与桥里没有任何 if preset == "xxx"：预设只是「一键接入」时写进 bridge-<id>.json 的内容。
// 删掉或改坏某条预设，程序照常运行——校验不过的条目单独跳过，不牵连其余平台。
package mcpbridge

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
)

//go:embed presets/catalog.json
var presetFS embed.FS

// Preset 预设的**展示面**（前端「一键接入」下拉与 AI 管理动作共用，形状保持不变）。
type Preset struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	BaseURL     string   `json:"baseUrl"`
	AuthEnv     string   `json:"authEnv"`
	Tools       []string `json:"tools"`
	Slots       []string `json:"slots"`
	Group       string   `json:"group,omitempty"`  // 下拉分组（空 = 「其他」）
	Hidden      bool     `json:"hidden,omitempty"` // true = 不进前端下拉（自建 / 内部网关）
}

// presetEntry 目录里的一条：元数据 + 内联的桥配置（baseUrl / auth / tools 与 Config 同形）。
type presetEntry struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Group       string `json:"group,omitempty"`
	Description string `json:"description,omitempty"`
	Hidden      bool   `json:"hidden,omitempty"`
	Config
}

// Catalog 一整份预设目录（内置与远端同形）。
type Catalog struct {
	Version string        `json:"version"`
	Source  string        `json:"source,omitempty"`
	Entries []presetEntry `json:"presets"`
}

// slots 目录里声明的能力槽（= tools 的键，排序）。**不含派生名**（`video__status` /
// `video__cancel` 由 ToolNames 一并返回）：派生态要下发给执行侧，但不是可绑定的能力槽。
func (e presetEntry) slots() []string {
	names := make([]string, 0, len(e.Tools))
	for name := range e.Tools {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// dto 展示面。
func (e presetEntry) dto() Preset {
	out := Preset{
		ID:          e.ID,
		Name:        strings.TrimSpace(e.Name),
		Description: e.Description,
		BaseURL:     e.BaseURL,
		Tools:       e.ToolNames(), // 含派生名的完整工具表（AddPreset 的 enabledTools 用）
		Slots:       e.slots(),     // 只含能力槽（绑定时用）
		Group:       e.Group,
		Hidden:      e.Hidden,
	}
	if out.Name == "" {
		out.Name = e.ID
	}
	if e.Auth != nil {
		out.AuthEnv = e.Auth.Env
	}
	return out
}

// ConfigJSON 供 AddPreset 写 bridge-<id>.json：只写配置面，不带元数据。
func (e presetEntry) ConfigJSON() ([]byte, error) {
	return json.MarshalIndent(e.Config, "", "  ")
}

// DisplayName 展示名（没写 name 时退回 id）。
func (p Preset) DisplayName() string {
	if strings.TrimSpace(p.Name) != "" {
		return p.Name
	}
	return p.ID
}

// Builtin 解析内置目录；失败返回空目录（预设坏了也要能打开页面）。
func Builtin() Catalog {
	raw, err := presetFS.ReadFile("presets/catalog.json")
	if err != nil {
		return Catalog{}
	}
	catalog, err := ParseCatalog(string(raw))
	if err != nil {
		return Catalog{}
	}
	return catalog
}

// ParseCatalog 解析并逐条校验。**单条不合格只跳过该条**，不整份丢弃——远端表里多一条
// 写坏的条目不该让其余平台一起消失（模型表是「整份失败即丢弃」，这里条目彼此独立）。
func ParseCatalog(text string) (Catalog, error) {
	var catalog Catalog
	if err := json.Unmarshal([]byte(text), &catalog); err != nil {
		return Catalog{}, fmt.Errorf("预设目录不是合法 JSON：%w", err)
	}
	if len(catalog.Entries) == 0 {
		return Catalog{}, errors.New("预设目录缺少 presets 数组")
	}
	kept := make([]presetEntry, 0, len(catalog.Entries))
	seen := make(map[string]bool, len(catalog.Entries))
	for _, entry := range catalog.Entries {
		id := strings.TrimSpace(entry.ID)
		if id == "" || seen[id] {
			continue
		}
		entry.ID = id
		// 条目必须是一份能通过桥校验的配置：占位符写错、baseUrl 非 https 等在这里就挡掉，
		// 避免用户点了「接入」才收到 400。
		if err := entry.Validate(); err != nil {
			continue
		}
		seen[id] = true
		kept = append(kept, entry)
	}
	if len(kept) == 0 {
		return Catalog{}, errors.New("预设目录里没有可用条目（每条都未通过桥配置校验）")
	}
	catalog.Entries = kept
	return catalog, nil
}

// MergeCatalogs 合并两份目录：远端同 id 覆盖内置，多出的追加。
// 内置里 hidden 的条目（自建网关）不受远端影响——远端既拿不到它，也不能取消它的隐藏。
func MergeCatalogs(base, remote Catalog) Catalog {
	merged := Catalog{Version: base.Version, Source: base.Source}
	index := make(map[string]int, len(base.Entries)+len(remote.Entries))
	for _, entry := range base.Entries {
		index[entry.ID] = len(merged.Entries)
		merged.Entries = append(merged.Entries, entry)
	}
	for _, entry := range remote.Entries {
		if at, ok := index[entry.ID]; ok {
			entry.Hidden = entry.Hidden || merged.Entries[at].Hidden
			merged.Entries[at] = entry
			continue
		}
		index[entry.ID] = len(merged.Entries)
		merged.Entries = append(merged.Entries, entry)
	}
	if strings.TrimSpace(remote.Version) != "" {
		merged.Version = remote.Version
		merged.Source = "同步"
	}
	return merged
}

// DTOs 目录的全部展示面条目（按 id 排序）。
func (c Catalog) DTOs() []Preset {
	out := make([]Preset, 0, len(c.Entries))
	for _, entry := range c.Entries {
		out = append(out, entry.dto())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// ByID 在目录里查找单条（返回展示面与写盘用的配置字节）。
func (c Catalog) ByID(id string) (Preset, []byte, bool) {
	id = strings.TrimSpace(id)
	for _, entry := range c.Entries {
		if entry.ID != id {
			continue
		}
		raw, err := entry.ConfigJSON()
		if err != nil {
			return Preset{}, nil, false
		}
		return entry.dto(), raw, true
	}
	return Preset{}, nil, false
}

// Presets 内置目录的全部展示面条目（按 id 排序）。
func Presets() []Preset { return Builtin().DTOs() }

// PresetByID 取**内置**目录里的单条预设。合并远端之后的查找在 internal/toolsettings
// （那边才知道缓存文件位置），本函数保留给只认内置的调用点。
func PresetByID(id string) (Preset, []byte, error) {
	preset, raw, ok := Builtin().ByID(id)
	if !ok {
		return Preset{}, nil, fmt.Errorf("未知预设：%s", strings.TrimSpace(id))
	}
	return preset, raw, nil
}
