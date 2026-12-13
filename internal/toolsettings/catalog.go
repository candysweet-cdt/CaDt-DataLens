// catalog.go：预设目录的合并与展示（内置 + 远端缓存）。
//
// 合并规则真源在 mcpbridge.MergeCatalogs（远端同 id 覆盖内置、多出的追加、hidden 不可被远端取消）。
// 这里只负责「找到缓存文件并读到文本」——远端拉取/校验/落盘在 internal/presetcatalog，
// 缓存坏掉时退回内置目录，绝不半份生效。
package toolsettings

import (
	"fmt"
	"strings"

	"datalens/internal/mcpbridge"
	"datalens/internal/presetcatalog"
)

// presetCatalog 合并后的目录 + 缓存落盘时间（0 = 从未同步）+ 缓存路径。
func (s *Service) presetCatalog() (mcpbridge.Catalog, int64, string) {
	base := mcpbridge.Builtin()
	root, err := s.root()
	if err != nil {
		return base, 0, ""
	}
	path := presetcatalog.PathAt(root)
	text, fetchedAt, err := presetcatalog.ReadAt(path)
	if err != nil || strings.TrimSpace(text) == "" {
		return base, 0, path
	}
	remote, perr := mcpbridge.ParseCatalog(text)
	if perr != nil {
		// 缓存坏了：按内置目录跑（页面照常可用），下次同步会覆盖掉它。
		return base, fetchedAt, path
	}
	return mcpbridge.MergeCatalogs(base, remote), fetchedAt, path
}

// presetInfos 前端「一键接入」下拉：合并后的可见条目（hidden 的自建网关不进列表）。
func (s *Service) presetInfos() []map[string]interface{} {
	catalog, _, _ := s.presetCatalog()
	list := catalog.DTOs()
	out := make([]map[string]interface{}, 0, len(list))
	for _, preset := range list {
		if preset.Hidden {
			continue
		}
		out = append(out, map[string]interface{}{
			"id": preset.ID, "name": preset.DisplayName(), "group": preset.Group,
			"description": preset.Description, "baseUrl": preset.BaseURL,
			"authEnv": preset.AuthEnv, "tools": preset.Tools, "slots": preset.Slots,
		})
	}
	return out
}

// presetCatalogMeta 目录版本与同步状态（前端显示「内置 vX」/「已同步 vX · 时间」）。
func (s *Service) presetCatalogMeta() map[string]interface{} {
	catalog, fetchedAt, path := s.presetCatalog()
	return map[string]interface{}{
		"version":        catalog.Version,
		"source":         catalog.Source,
		"fetchedAt":      fetchedAt,
		"builtinVersion": mcpbridge.Builtin().Version,
		"path":           path,
		"count":          len(catalog.Entries),
	}
}

// presetByID 在合并目录里取一条（含写盘用的配置字节）。
func (s *Service) presetByID(id string) (mcpbridge.Preset, []byte, error) {
	catalog, _, _ := s.presetCatalog()
	preset, raw, ok := catalog.ByID(id)
	if !ok {
		return mcpbridge.Preset{}, nil, fmt.Errorf("未知预设：%s", strings.TrimSpace(id))
	}
	return preset, raw, nil
}
