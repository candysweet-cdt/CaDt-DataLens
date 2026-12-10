package webtools

// external-tools.json 的默认位置与保存合并规则（原 main/webtools_config.go 的路径与掩码逻辑）。

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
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
