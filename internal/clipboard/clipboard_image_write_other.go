//go:build !windows

package clipboard

import "errors"

// SetImage 只在 Windows 上实现了系统剪贴板图片写入；其它平台明确报错而不是静默成功。
func SetImage([]byte) error {
	return errors.New("系统剪贴板图片写入仅支持 Windows")
}
