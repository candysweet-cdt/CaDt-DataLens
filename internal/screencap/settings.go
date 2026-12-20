// settings.go：截图设置的取值归一。磁盘形状归 internal/appconfig（config.json 的 capture 段），
// 合法性与词表归本包——两侧一致性由 screencap 的 parity 测试守住（MarketSource 的先例）。
package screencap

import (
	"regexp"
	"strings"
)

// Settings 是引擎读到的截图设置。
type Settings struct {
	// Enabled 为假时不注册热键。
	Enabled bool
	// Hotkey 是 Wails 加速器写法的全局热键。
	Hotkey string
	// SaveDir 非空时「保存」直接落盘到这里；为空则每次弹保存对话框。
	SaveDir string
	// CopyOnSave 为真时保存后同时写剪贴板。
	CopyOnSave bool
}

// DefaultSettings 是没有配置时的取值。
func DefaultSettings() Settings {
	return Settings{Enabled: true, Hotkey: DefaultHotkey}
}

// NormalizeSettings 归一设置：热键不合法、或与本应用其它全局热键撞车时回落默认值。
// reserved 是根壳登记的其它全局热键（已归一的加速器写法）。
func NormalizeSettings(s Settings, reserved ...string) Settings {
	out := DefaultSettings()
	out.Enabled = s.Enabled
	out.SaveDir = strings.TrimSpace(s.SaveDir)
	out.CopyOnSave = s.CopyOnSave
	if hotkey := NormalizeHotkey(s.Hotkey); hotkey != "" {
		clash := false
		for _, r := range reserved {
			clash = clash || NormalizeHotkey(r) == hotkey
		}
		if !clash {
			out.Hotkey = hotkey
		}
	}
	return out
}

var (
	hotkeyKeyRe = regexp.MustCompile(`^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4]))$`)
	// hotkeyModifiers 把修饰键的各种写法归到固定档位（Ctrl → Alt → Shift → Super）。
	hotkeyModifiers = map[string]int{
		"ctrl": 0, "control": 0,
		"alt": 1, "option": 1,
		"shift": 2,
		"super": 3, "win": 3, "cmd": 3, "meta": 3,
	}
)

// NormalizeHotkey 把热键写法归一成 Wails 加速器：修饰键按 Ctrl → Alt → Shift → Super 固定排序、
// 按键大写；不合法返回空串。只认「修饰键 + 字母 / 数字 / F1–F24」，或裸 F 键——
// 裸字母 / 数字会被全局抢占，一个应用没理由这么做。
func NormalizeHotkey(accel string) string {
	parts := strings.Split(strings.TrimSpace(accel), "+")
	mods := [4]bool{}
	key := ""
	for _, raw := range parts {
		token := strings.ToLower(strings.TrimSpace(raw))
		idx, isMod := hotkeyModifiers[token]
		switch {
		case token == "":
			return "" // 连续加号 / 空段
		case isMod && key != "":
			return "" // 按键必须在最后
		case isMod:
			mods[idx] = true
		case key != "":
			return "" // 只能有一个非修饰键
		default:
			key = strings.ToUpper(token)
		}
	}
	if key == "" || !hotkeyKeyRe.MatchString(key) {
		return ""
	}
	anyMod := mods[0] || mods[1] || mods[2] || mods[3]
	if !anyMod && !strings.HasPrefix(key, "F") {
		return ""
	}
	names := [4]string{"Ctrl", "Alt", "Shift", "Super"}
	out := make([]string, 0, 5)
	for i, on := range mods {
		if on {
			out = append(out, names[i])
		}
	}
	return strings.Join(append(out, key), "+")
}
