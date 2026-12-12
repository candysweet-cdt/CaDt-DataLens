// bridge.go：HTTP 工具桥的宿主侧接线——env 密文、预设一键添加、桥配置保存。
//
// 桥进程本身不碰 dpapi：主程序在 spawn 前把 env 里的 dpapi:<id> 解密注入
// （mcp 传输层的 mcpChildEnv）。明文只存在于子进程环境与凭据文件（密文）。
package toolsettings

import (
	"errors"
	"fmt"
	"hash/fnv"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"datalens/internal/mcpbridge"
	"datalens/internal/toolconfig"
)

var envKeyRule = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// envRefID 为某个来源的某个 env 键生成稳定的 dpapi 引用 id（配置里只出现引用）。
func envRefID(sourceID, envKey string) string {
	id := "source-env-" + sourceID + "-" + envKey
	replacer := strings.NewReplacer(" ", "_")
	id = replacer.Replace(id)
	if len(id) <= 64 {
		return id
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(id))
	return fmt.Sprintf("source-env-%08x", h.Sum32())
}

// sealSecret 统一加密入口：平台不支持 / 明文透传都拒绝（绝不退回明文）。
func (s *Service) sealSecret(plain, description string) (string, error) {
	if s.deps.Seal == nil {
		return "", errors.New("当前平台不支持加密存储，无法保存密钥")
	}
	sealed, err := s.deps.Seal(plain, description)
	if err != nil {
		return "", fmt.Errorf("密钥加密失败：%w", err)
	}
	if strings.TrimSpace(sealed) == "" || sealed == plain {
		return "", errors.New("当前平台不支持加密存储，已拒绝以明文落盘")
	}
	return sealed, nil
}

// ToolsConfigSetSourceEnvSecret 给 stdio 来源的某个环境变量设置密文。
// 配置写 env[envKey] = dpapi:<id>；明文只进 tool-keys.json（密文）。
func (s *Service) ToolsConfigSetSourceEnvSecret(sourceID, envKey, value string) error {
	id := strings.TrimSpace(sourceID)
	key := strings.TrimSpace(envKey)
	plain := strings.TrimSpace(value)
	if id == "" {
		return errors.New("未指定工具来源")
	}
	if !envKeyRule.MatchString(key) {
		return errors.New("环境变量名不合法（只允许字母数字下划线，不能以数字开头）")
	}
	if plain == "" {
		return errors.New("密钥不能为空")
	}
	root, err := s.root()
	if err != nil {
		return err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return err
	}
	src, ok := cfg.Sources[id]
	if !ok {
		return fmt.Errorf("工具来源 %s 不存在", id)
	}
	if src.Transport != toolconfig.TransportStdio {
		return fmt.Errorf("工具来源 %s 不是本地来源，无需环境变量密钥", id)
	}
	sealed, err := s.sealSecret(plain, "CaDt-DataLens 外部工具环境变量："+id+"/"+key)
	if err != nil {
		return err
	}
	store, err := readKeyStore(s.keyStorePath())
	if err != nil {
		return err
	}
	refID := envRefID(id, key)
	store[refID] = sealed
	if err := writeKeyStore(s.keyStorePath(), store); err != nil {
		return err
	}
	if src.Env == nil {
		src.Env = map[string]string{}
	}
	src.Env[key] = toolconfig.KeyRef(refID)
	cfg.Sources[id] = src
	return toolconfig.Write(path, cfg)
}

// ToolsConfigClearSourceEnvSecret 清空某来源的环境变量密钥（幂等）。
func (s *Service) ToolsConfigClearSourceEnvSecret(sourceID, envKey string) error {
	id := strings.TrimSpace(sourceID)
	key := strings.TrimSpace(envKey)
	if id == "" {
		return errors.New("未指定工具来源")
	}
	root, err := s.root()
	if err != nil {
		return err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return err
	}
	src, ok := cfg.Sources[id]
	if !ok {
		return fmt.Errorf("工具来源 %s 不存在", id)
	}
	if src.Env != nil {
		if ref, has := src.Env[key]; has {
			if toolconfig.IsKeyRef(ref) {
				store, err := readKeyStore(s.keyStorePath())
				if err != nil {
					return err
				}
				if _, has := store[strings.TrimPrefix(ref, "dpapi:")]; has {
					delete(store, strings.TrimPrefix(ref, "dpapi:"))
					if err := writeKeyStore(s.keyStorePath(), store); err != nil {
						return err
					}
				}
			}
			delete(src.Env, key)
			if len(src.Env) == 0 {
				src.Env = nil
			}
			cfg.Sources[id] = src
			return toolconfig.Write(path, cfg)
		}
	}
	return nil
}

// ToolsConfigAddPreset 预设一键添加：写 bridge-<id>.json + 建 stdio 来源 + 可选存 Key + 绑槽。
func (s *Service) ToolsConfigAddPreset(presetID, apiKey string, slots []string) (map[string]interface{}, error) {
	preset, raw, err := mcpbridge.PresetByID(presetID)
	if err != nil {
		return nil, err
	}
	root, err := s.root()
	if err != nil {
		return nil, err
	}
	bridgePath := filepath.Join(root, "bridge-"+preset.ID+".json")
	if err := writeFilePrivate(bridgePath, raw); err != nil {
		return nil, err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return nil, err
	}
	sourceID := uniqueSourceID(cfg.Sources, "bridge-"+preset.ID)
	executable, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("无法定位程序路径：%w", err)
	}
	env := map[string]string{}
	var secretRef string
	if preset.AuthEnv != "" {
		// 即使 Key 留空也保留 env 键：页面按「已配置 / 未配置」展示，用户可以稍后补填。
		env[preset.AuthEnv] = ""
		if strings.TrimSpace(apiKey) != "" {
			sealed, err := s.sealSecret(strings.TrimSpace(apiKey), "CaDt-DataLens 外部工具环境变量："+sourceID+"/"+preset.AuthEnv)
			if err != nil {
				return nil, err
			}
			store, err := readKeyStore(s.keyStorePath())
			if err != nil {
				return nil, err
			}
			refID := envRefID(sourceID, preset.AuthEnv)
			store[refID] = sealed
			if err := writeKeyStore(s.keyStorePath(), store); err != nil {
				return nil, err
			}
			secretRef = refID
			env[preset.AuthEnv] = toolconfig.KeyRef(refID)
		}
	}
	cfg.Sources[sourceID] = toolconfig.Source{
		Transport:    toolconfig.TransportStdio,
		Command:      executable,
		Args:         []string{"mcp-bridge", "--config", bridgePath},
		Env:          env,
		EnabledTools: append([]string(nil), preset.Tools...),
		Notes:        "HTTP 工具桥（预设 " + preset.ID + "）",
	}
	bind := slots
	if len(bind) == 0 {
		bind = preset.Slots
	}
	for _, slot := range bind {
		key := strings.ToLower(strings.TrimSpace(slot))
		if _, ok := toolconfig.CapabilityLabels[key]; !ok {
			continue
		}
		cfg.Capabilities[key] = toolconfig.CapabilitySlot{Backends: []toolconfig.Backend{{
			Name: key, Source: sourceID, Tool: key,
		}}}
	}
	if err := toolconfig.Write(path, cfg); err != nil {
		return nil, err
	}
	return map[string]interface{}{
		"config":     cfg,
		"sourceId":   sourceID,
		"bridgePath": bridgePath,
		"keyRef":     secretRef,
	}, nil
}

// ToolsConfigSaveBridge 保存桥配置文本（校验 + 写文件 + 同步该来源的 enabledTools）。
func (s *Service) ToolsConfigSaveBridge(sourceID, content string) (map[string]interface{}, error) {
	id := strings.TrimSpace(sourceID)
	if id == "" {
		return nil, errors.New("未指定工具来源")
	}
	bridgeCfg, err := mcpbridge.ParseConfig([]byte(content))
	if err != nil {
		return nil, err
	}
	root, err := s.root()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(root, "tools.json")
	cfg, err := toolconfig.Read(path)
	if err != nil {
		return nil, err
	}
	src, ok := cfg.Sources[id]
	if !ok {
		return nil, fmt.Errorf("工具来源 %s 不存在", id)
	}
	bridgePath := bridgePathOf(src)
	if bridgePath == "" {
		return nil, fmt.Errorf("工具来源 %s 不是 HTTP 工具桥（未声明 mcp-bridge --config）", id)
	}
	if err := writeFilePrivate(bridgePath, []byte(content)); err != nil {
		return nil, err
	}
	src.EnabledTools = bridgeCfg.ToolNames()
	cfg.Sources[id] = src
	// 桥配置删掉某个工具后，引用它的能力后端成为悬空项：保存时一并裁掉
	//（与删除来源同口径，避免整份配置因为一个旧绑定而写不进去）。
	enabled := make(map[string]bool, len(src.EnabledTools))
	for _, tool := range src.EnabledTools {
		enabled[tool] = true
	}
	for key, slot := range cfg.Capabilities {
		kept := slot.Backends[:0]
		for _, backend := range slot.Backends {
			if backend.Source == id && !enabled[backend.Tool] {
				continue
			}
			kept = append(kept, backend)
		}
		slot.Backends = kept
		cfg.Capabilities[key] = slot
	}
	if err := toolconfig.Write(path, cfg); err != nil {
		return nil, err
	}
	return map[string]interface{}{"config": cfg, "tools": bridgeCfg.ToolNames()}, nil
}

// bridgePathOf 从 stdio 来源的 args 里取 `mcp-bridge --config <path>` 的路径。
func bridgePathOf(src toolconfig.Source) string {
	if src.Transport != toolconfig.TransportStdio {
		return ""
	}
	for i := 0; i < len(src.Args)-1; i++ {
		if src.Args[i] == "--config" {
			return strings.TrimSpace(src.Args[i+1])
		}
	}
	return ""
}

// bridgeInfos 为前端桥配置编辑器提供每个桥来源的路径 / 内容 / 工具清单。
func (s *Service) bridgeInfos(cfg toolconfig.Config) map[string]map[string]interface{} {
	out := map[string]map[string]interface{}{}
	names := make([]string, 0, len(cfg.Sources))
	for name := range cfg.Sources {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		path := bridgePathOf(cfg.Sources[name])
		if path == "" {
			continue
		}
		info := map[string]interface{}{"path": path}
		raw, err := os.ReadFile(path)
		if err != nil {
			info["error"] = "读取桥配置失败：" + err.Error()
		} else {
			info["content"] = string(raw)
			if parsed, err := mcpbridge.ParseConfig(raw); err == nil {
				info["tools"] = parsed.ToolNames()
			} else {
				info["error"] = err.Error()
			}
		}
		out[name] = info
	}
	return out
}

// presetInfos 预设列表（前端一键添加下拉）。hidden 的预设（自建/内部网关）不进下拉，
// 但文件保留：手动填地址或 AI 管理动作仍可用 PresetByID 拿到。
func presetInfos() []map[string]interface{} {
	presets := mcpbridge.Presets()
	out := make([]map[string]interface{}, 0, len(presets))
	for _, preset := range presets {
		if preset.Hidden {
			continue
		}
		out = append(out, map[string]interface{}{
			"id": preset.ID, "name": preset.DisplayName(), "group": preset.Group, "baseUrl": preset.BaseURL,
			"authEnv": preset.AuthEnv, "tools": preset.Tools, "slots": preset.Slots,
		})
	}
	return out
}

func uniqueSourceID(existing map[string]toolconfig.Source, base string) string {
	if _, ok := existing[base]; !ok {
		return base
	}
	for i := 2; i < 100; i++ {
		candidate := fmt.Sprintf("%s-%d", base, i)
		if _, ok := existing[candidate]; !ok {
			return candidate
		}
	}
	return base + "-x"
}

func writeFilePrivate(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}
