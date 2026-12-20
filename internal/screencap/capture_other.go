//go:build !windows

package screencap

// capture_other.go：非 Windows 平台没有屏幕截图能力。这里返回 nil 平台，引擎按「不支持」
// 处理：绑定返回 ErrUnsupported、热键不注册、设置回显标明不支持（见 screencap.go 的
// Supported / Enabled）。不写一组空桩——桩的签名要跟着 Platform 接口改，纯增维护面。

// NativePlatform 在非 Windows 平台返回 nil。
func NativePlatform() Platform { return nil }
