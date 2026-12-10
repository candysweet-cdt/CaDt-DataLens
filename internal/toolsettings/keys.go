// keys.go：明文凭据的加密落库（tool-keys.json）。
//
// 为什么不把密文塞回 tools.json：配置会被用户查看、备份、偶尔贴进群里求助；
// 凭据单独一份文件（0600）更容易在排查时整份排除，也让「配置里只有 dpapi:<id> 引用」
// 这条硬约束在文件层面就可验证。文件内容是 {引用id: base64(DPAPI 密文)}。
package toolsettings

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"datalens/internal/atomfile"
)

const keyStoreFileMax = 256 << 10

// writeKeyStore 原子写入凭据文件（0600）。空集合写空对象，避免留下半截文件。
func writeKeyStore(path string, entries map[string]string) error {
	if path == "" {
		return errors.New("无法定位凭据文件路径")
	}
	if entries == nil {
		entries = map[string]string{}
	}
	data, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return err
	}
	if len(data) > keyStoreFileMax {
		return errors.New("凭据文件超出体积上限")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return atomfile.WriteFileAtomicMode(path, data, 0o600)
}

// readKeyStore 读取凭据文件；不存在返回空表（不是错误：还没配过任何 Key）。
func readKeyStore(path string) (map[string]string, error) {
	out := map[string]string{}
	if path == "" {
		return out, nil
	}
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return out, nil
		}
		return out, err
	}
	if info.Size() > keyStoreFileMax {
		return out, errors.New("凭据文件超出体积上限")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return map[string]string{}, errors.New("凭据文件损坏（不是合法 JSON）")
	}
	return out, nil
}
