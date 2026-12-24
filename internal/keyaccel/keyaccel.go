// Package keyaccel 归一全局热键的加速器写法（纯函数叶子包，不 import 任何 internal 域）。
//
// 词表与 internal/screencap 原有实现一致，现抽出来供 screencap 与 internal/hotkeys 共用：
// 只认「修饰键 + 字母 / 数字 / F1–F24」或裸 F 键——裸字母 / 数字会被全局抢占，
// 一个应用没理由这么做。修饰键按 Ctrl → Alt → Shift → Super 固定排序。
package keyaccel

import (
	"regexp"
	"strings"
)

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

// Normalize 把热键写法归一成 Wails 加速器：修饰键固定排序、按键大写；
// 不合法返回空串。合法形态见包注释。
func Normalize(accel string) string {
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
