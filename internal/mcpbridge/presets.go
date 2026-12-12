// presets.go：随 exe 分发的桥预设（纯数据，不是代码分支）。
//
// 核心与桥里没有任何 if preset == "xxx"：预设只是「一键添加」时写进
// bridge-<id>.json 的初始内容。删掉或改坏预设文件，程序照常运行。
package mcpbridge

import (
	"embed"
	"fmt"
	"sort"
	"strings"
)

//go:embed presets/*.json
var presetFS embed.FS

// Preset 预设元数据（前端「一键添加」列表与 AI 管理动作共用）。
type Preset struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	BaseURL     string   `json:"baseUrl"`
	AuthEnv     string   `json:"authEnv"`
	Tools       []string `json:"tools"`
	Slots       []string `json:"slots"`
	Group       string   `json:"group,omitempty"` // 下拉分组（空 = 「其他」）
	Hidden      bool     `json:"hidden,omitempty"` // true = 不进前端下拉（自建/内部网关）
}

// Presets 返回全部预设（按 id 排序）。
func Presets() []Preset {
	entries, err := presetFS.ReadDir("presets")
	if err != nil {
		return nil
	}
	out := make([]Preset, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".json")
		raw, err := presetFS.ReadFile("presets/" + entry.Name())
		if err != nil {
			continue
		}
		cfg, err := ParseConfig(raw)
		if err != nil {
			continue
		}
		slots := make([]string, 0, len(cfg.Tools))
		for name := range cfg.Tools {
			slots = append(slots, name)
		}
		sort.Strings(slots)
		preset := Preset{ID: id, Name: id, Description: "", BaseURL: cfg.BaseURL,
			Tools: cfg.ToolNames(), Slots: slots, Group: cfg.Group, Hidden: cfg.Hidden}
		if cfg.Auth != nil {
			preset.AuthEnv = cfg.Auth.Env
		}
		out = append(out, preset)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// PresetByID 取单个预设的原始内容与元数据。
func PresetByID(id string) (Preset, []byte, error) {
	id = strings.TrimSpace(id)
	for _, preset := range Presets() {
		if preset.ID != id {
			continue
		}
		raw, err := presetFS.ReadFile("presets/" + id + ".json")
		if err != nil {
			return Preset{}, nil, err
		}
		return preset, raw, nil
	}
	return Preset{}, nil, fmt.Errorf("未知预设：%s", id)
}

// DisplayName 给前端展示的名称（预设不带展示元数据，用 id；UI 可自行映射）。
func (p Preset) DisplayName() string {
	if strings.TrimSpace(p.Name) != "" {
		return p.Name
	}
	return p.ID
}
