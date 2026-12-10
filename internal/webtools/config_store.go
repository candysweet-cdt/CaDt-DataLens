package webtools

// external-tools.json 的默认位置与保存合并规则（原 main/webtools_config.go 的路径与掩码逻辑）。

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/appdata"
	"datalens/internal/sessionlock"
)

// configLockWait 跨进程写锁等待上限：读-改-写只在保存瞬间争用，3s 足够覆盖另一窗口的落盘。
const configLockWait = 3 * time.Second

// lockConfigStore 拿「读-改-写」的跨进程互斥（多窗口是多进程，包级 sync.Mutex 不够）。
// 每家 provider 的 apiKey 留空表示保持原值，所以整段读旧值 → 合并 → 落盘必须串行：
// 否则 B 读到 A 写之前的旧文件、合并后写回，把 A 刚设置的新 key 回滚掉。
func lockConfigStore(path string) (*sessionlock.FileLock, error) {
	return sessionlock.LockFile(path+".lock", configLockWait)
}

// ConfigPath 返回 external-tools.json 的绝对路径；应用数据目录不可用时返回空。
func ConfigPath() string {
	root := appdata.Root()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "external-tools.json")
}

// LoadDefaultConfig 从默认路径加载配置。
func LoadDefaultConfig() (Config, error) {
	path := ConfigPath()
	if path == "" {
		return Config{}, appdata.ErrNoRoot
	}
	return LoadConfig(path)
}

// mergeProviderKeys 按 id 把旧配置的 Key 并回新 payload：前端掩码视图不带明文，
// 保存时某家 apiKey 为空 = 保持原值（清空走 ClearProviderAPIKey）。
// 旧配置已不存在的 id（本轮新加的条目）保持 payload 原样。
func mergeProviderKeys(old, next Config) Config {
	keys := make(map[string]string, len(old.Providers))
	for _, p := range old.Providers {
		keys[p.ID] = p.APIKey
	}
	for i := range next.Providers {
		if strings.TrimSpace(next.Providers[i].APIKey) == "" {
			next.Providers[i].APIKey = keys[next.Providers[i].ID]
		}
	}
	return next
}

// loadForSave 保存前的读旧值：文件损坏（ErrConfigCorrupt）时先把坏文件备份为
// .corrupt-<时间戳> 再以默认配置覆盖修复（原文件不丢、可人工找回）；IO 错误
// 直接上抛中止保存——瞬时读失败若按默认配置继续写，会把全部 Key 静默清掉。
func loadForSave(path string) (Config, error) {
	cfg, err := LoadConfig(path)
	if err == nil {
		return cfg, nil
	}
	if !errors.Is(err, ErrConfigCorrupt) {
		return Config{}, err
	}
	if raw, readErr := os.ReadFile(path); readErr == nil {
		backup := fmt.Sprintf("%s.corrupt-%s", path, time.Now().Format("20060102-150405"))
		_ = os.WriteFile(backup, raw, 0o600)
	}
	return DefaultConfig(), nil
}

// IsEmptyPatch 判断补丁是否没有任何改动项（前端无操作保存时会发空补丁）。
func IsEmptyPatch(patch ConfigPatch) bool {
	return len(patch.Providers) == 0 &&
		len(patch.DeletedProviderIDs) == 0 &&
		len(patch.Capabilities) == 0 &&
		len(patch.MCPBindings) == 0 &&
		patch.SearchCount == nil &&
		patch.BridgeMailboxEnabled == nil
}

// MergeAndPatchConfig 用增量补丁更新默认路径配置：锁内读最新文件 → ApplyConfigPatch
// → 落盘。补丁只携带改动项，双窗口各改各的条目互不覆盖（整份回写做不到这点）。
// 空补丁直接返回成功不写文件——无操作保存不该重写整份配置，更不该在文件损坏时
// 借机触发「备份坏文件 + 默认配置覆盖」的修复路径把全部 Key 清掉。
func MergeAndPatchConfig(patch ConfigPatch) error {
	if IsEmptyPatch(patch) {
		return nil
	}
	path := ConfigPath()
	if path == "" {
		return appdata.ErrNoRoot
	}
	lock, err := lockConfigStore(path)
	if err != nil {
		return err
	}
	defer lock.Release()
	old, err := loadForSave(path)
	if err != nil {
		return err
	}
	next, err := ApplyConfigPatch(old, patch)
	if err != nil {
		return err
	}
	return SaveConfig(path, next)
}

// MergeAndSaveConfig 用前端 payload 更新默认路径配置；每家 apiKey 留空表示保持原值。
// 整份回写仅作旧后端回退路径保留，新前端走 MergeAndPatchConfig。
func MergeAndSaveConfig(payload map[string]interface{}) error {
	path := ConfigPath()
	if path == "" {
		return appdata.ErrNoRoot
	}
	lock, err := lockConfigStore(path)
	if err != nil {
		return err
	}
	defer lock.Release()
	old, err := loadForSave(path)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	var next Config
	if err := json.Unmarshal(raw, &next); err != nil {
		return err
	}
	next = mergeProviderKeys(old, next)
	return SaveConfig(path, next)
}

// SetBridgeMailboxEnabled 落盘跨 harness 桥接开关：读-改-写带跨进程锁，其余字段原样保留。
// 开关真源在这里（Go 侧），前端只读镜像。
func SetBridgeMailboxEnabled(enabled bool) error {
	path := ConfigPath()
	if path == "" {
		return appdata.ErrNoRoot
	}
	lock, err := lockConfigStore(path)
	if err != nil {
		return err
	}
	defer lock.Release()
	cfg, err := loadForSave(path)
	if err != nil {
		return err
	}
	cfg.BridgeMailboxEnabled = enabled
	return SaveConfig(path, cfg)
}

// ClearProviderAPIKey 清空指定服务提供商的 API Key（其余配置保留）。
func ClearProviderAPIKey(providerID string) error {
	providerID = strings.TrimSpace(providerID)
	if providerID == "" {
		return errors.New("未指定要清除 Key 的服务提供商")
	}
	path := ConfigPath()
	if path == "" {
		return appdata.ErrNoRoot
	}
	lock, err := lockConfigStore(path)
	if err != nil {
		return err
	}
	defer lock.Release()
	cfg, err := LoadConfig(path)
	if err != nil {
		return err
	}
	found := false
	for i := range cfg.Providers {
		if cfg.Providers[i].ID == providerID {
			cfg.Providers[i].APIKey = ""
			found = true
			break
		}
	}
	if !found {
		return errors.New("服务提供商不存在：" + providerID)
	}
	return SaveConfig(path, cfg)
}
