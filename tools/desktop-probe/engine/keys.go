//go:build windows

package engine

// keys.go：快捷键解析与按键注入（Shortcut / MultiSelect 的 Ctrl 保持）。

import (
	"fmt"
	"strconv"
	"strings"
)

const (
	keyExtended = 0x0001

	vkControl = 0x11
	vkShift   = 0x10
	vkMenu    = 0x12
)

var shortcutKeyNames = map[string]uint16{
	"ctrl": vkControl, "control": vkControl,
	"shift": vkShift,
	"alt":   vkMenu, "option": vkMenu,
	"win": 0x5B, "windows": 0x5B, "meta": 0x5B, "cmd": 0x5B,

	"enter": 0x0D, "return": 0x0D,
	"tab": 0x09, "esc": 0x1B, "escape": 0x1B,
	"space": 0x20, "spacebar": 0x20,
	"backspace": 0x08, "bksp": 0x08,
	"delete": 0x2E, "del": 0x2E,
	"insert": 0x2D, "ins": 0x2D,
	"home": 0x24, "end": 0x23,
	"pageup": 0x21, "pgup": 0x21,
	"pagedown": 0x22, "pgdn": 0x22,
	"up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
	"capslock": 0x14, "numlock": 0x90, "scrolllock": 0x91,
	"printscreen": 0x2C, "prtsc": 0x2C,
	"pause": 0x13,
	"menu":  0x5D,

	"plus": 0xBB, "minus": 0xBD,
	"comma": 0xBC, "period": 0xBE, "dot": 0xBE,
	"slash": 0xBF, "semicolon": 0xBA, "quote": 0xDE,
	"backtick": 0xC0, "grave": 0xC0,
	"leftbracket": 0xDB, "rightbracket": 0xDD, "backslash": 0xDC,

	"numpad0": 0x60, "numpad1": 0x61, "numpad2": 0x62, "numpad3": 0x63,
	"numpad4": 0x64, "numpad5": 0x65, "numpad6": 0x66, "numpad7": 0x67,
	"numpad8": 0x68, "numpad9": 0x69,
}

var punctuationKeys = map[string]uint16{
	"-": 0xBD, ",": 0xBC, ".": 0xBE, "/": 0xBF, ";": 0xBA, "'": 0xDE,
	"[": 0xDB, "]": 0xDD, "\\": 0xDC, "`": 0xC0, "=": 0xBB,
}

// extendedVKs 需要 KEYEVENTF_EXTENDEDKEY，否则方向键/功能键会被当成小键盘或无效键。
var extendedVKs = map[uint16]bool{
	0x2D: true, 0x2E: true, 0x24: true, 0x23: true, 0x21: true, 0x22: true, // insert/delete/home/end/pgup/pgdn
	0x25: true, 0x26: true, 0x27: true, 0x28: true, // arrows
	0x90: true, 0x2C: true, 0x5B: true, 0x5C: true, 0x5D: true, 0x6F: true, // numlock/prtsc/win/menu/numpad divide
	0xA3: true, 0xA5: true, // right ctrl / right alt
}

func vkFlags(vk uint16) uint32 {
	if extendedVKs[vk] {
		return keyExtended
	}
	return 0
}

func keyTokenVK(token string) (uint16, error) {
	key := strings.ToLower(strings.TrimSpace(token))
	if key == "" {
		return 0, fmt.Errorf("快捷键里有空键位")
	}
	if vk, ok := shortcutKeyNames[key]; ok {
		return vk, nil
	}
	if vk, ok := punctuationKeys[key]; ok {
		return vk, nil
	}
	if len(key) == 1 {
		c := key[0]
		switch {
		case c >= 'a' && c <= 'z':
			return uint16('A' + c - 'a'), nil
		case c >= '0' && c <= '9':
			return uint16(c), nil
		}
	}
	if strings.HasPrefix(key, "f") {
		if n, err := strconv.Atoi(key[1:]); err == nil && n >= 1 && n <= 24 {
			return uint16(0x70 + n - 1), nil
		}
	}
	return 0, fmt.Errorf("不认识的键位 %q", token)
}

func isModifierVK(vk uint16) bool {
	return vk == vkControl || vk == vkShift || vk == vkMenu || vk == 0x5B || vk == 0x5C
}

// parseShortcut 把 "ctrl+shift+s" 拆成修饰键列表与主键；最后一个非修饰键是主键。
func parseShortcut(shortcut string) ([]uint16, uint16, error) {
	parts := strings.Split(shortcut, "+")
	var mods []uint16
	var key uint16
	for i, part := range parts {
		vk, err := keyTokenVK(part)
		if err != nil {
			return nil, 0, err
		}
		last := i == len(parts)-1
		if isModifierVK(vk) && !last {
			mods = append(mods, vk)
			continue
		}
		if key != 0 {
			return nil, 0, fmt.Errorf("快捷键 %q 只能有一个主键", shortcut)
		}
		key = vk
	}
	if key == 0 {
		return nil, 0, fmt.Errorf("快捷键 %q 没有主键", shortcut)
	}
	return mods, key, nil
}

func sendKeyChord(shortcut string) error {
	if workerActive.Load() {
		if err := appShortcut(shortcut); err != nil {
			return err
		}
	}
	mods, key, err := parseShortcut(shortcut)
	if err != nil {
		return err
	}
	inputs := make([]input, 0, len(mods)*2+2)
	for _, m := range mods {
		inputs = append(inputs, newKeyInput(keybdInput{vk: m, flags: vkFlags(m)}))
	}
	inputs = append(inputs, newKeyInput(keybdInput{vk: key, flags: vkFlags(key)}))
	inputs = append(inputs, newKeyInput(keybdInput{vk: key, flags: vkFlags(key) | keyUp}))
	for i := len(mods) - 1; i >= 0; i-- {
		inputs = append(inputs, newKeyInput(keybdInput{vk: mods[i], flags: vkFlags(mods[i]) | keyUp}))
	}
	return sendInputs(inputs)
}

func keyDownVK(vk uint16) error {
	return sendInputs([]input{newKeyInput(keybdInput{vk: vk, flags: vkFlags(vk)})})
}

func keyUpVK(vk uint16) error {
	return sendInputs([]input{newKeyInput(keybdInput{vk: vk, flags: vkFlags(vk) | keyUp})})
}
