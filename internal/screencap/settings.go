// settings.go：截图设置的取值归一。磁盘形状归 internal/appconfig（config.json 的 capture 段），
// 合法性与词表归本包——两侧一致性由 screencap 的 parity 测试守住（MarketSource 的先例）。
package screencap

import (
	"errors"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"datalens/internal/keyaccel"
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
	// IncludeCursor 为真时抓帧把鼠标指针画进画面（做教程用）。
	IncludeCursor bool
	// RememberSelection 为真时，新一轮截图里页面恢复上次的选区（反复截同一块时省事）。缺省关：
	// 一进截图就带着上次的框，在它里面按下拖动成了「移动旧选区」，想换一块得先绕开它（2026-12-27 实机反馈）。
	RememberSelection bool
	// OCRChoice 是截图「文字识别」用 ocr 能力槽里的哪个后端（槽内的后端名）；空 = 槽里的第一个。
	// 槽里配了哪几家归外部工具管（tools.json），这里只记「选了哪一家」。
	OCRChoice string
	// LastSelection 是上一次截走的选区（哪块屏 + 该屏本地的物理像素）；nil = 还没截过。
	LastSelection *CaptureSelection
}

// CaptureSelection 是记住的一块选区：显示器设备名 + 该屏本地的物理像素矩形（原点在左上角）。
// 按屏记是因为每块屏各有一扇遮罩页、坐标不出屏；换过分辨率后被钳到屏内。
type CaptureSelection struct {
	Device string
	X, Y   int
	Width  int
	Height int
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
	out.IncludeCursor = s.IncludeCursor
	out.RememberSelection = s.RememberSelection
	out.OCRChoice = normalizeOCRChoice(s.OCRChoice)
	out.LastSelection = NormalizeSelection(s.LastSelection)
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

// SaveOptions 是设置页能改的那几项截图设置（热键与总开关走统一的全局快捷键设置，不在这里）。
type SaveOptions struct {
	SaveDir           string
	CopyOnSave        bool
	IncludeCursor     bool
	RememberSelection bool
	OCRChoice         string
}

// saveDirMax 是保存目录的长度上限（字节）：正常路径远短于此，超长的只可能是粘贴错了东西。
const saveDirMax = 1024

// ocrChoiceMax 是「文字识别用哪家」后端名的长度上限（字节）：槽里的后端名是短标识（backend-1 这类，
// 或用户在高级设置里起的名字），远短于此。
const ocrChoiceMax = 128

// normalizeOCRChoice 归一后端名：去掉首尾空白；超长或带控制字符的当没选（config.json 可以手改）。
func normalizeOCRChoice(choice string) string {
	choice = strings.TrimSpace(choice)
	if len(choice) > ocrChoiceMax || strings.ContainsFunc(choice, unicode.IsControl) {
		return ""
	}
	return choice
}

// ErrSaveDirRelative 保存目录不是绝对路径。
var ErrSaveDirRelative = errors.New("保存目录必须是绝对路径")

// ErrSaveUnsupported 当前宿主不支持改截图设置（没注入 SaveSettings：不支持的平台与测试环境）。
var ErrSaveUnsupported = errors.New("当前不支持修改截图设置")

// SaveOptions 校验并落盘设置页提交的取值，返回落定后的设置视图（以重新读到的为准，不用提交上来的回填：
// 宿主可能对取值再归一一次）。
func (e *Engine) SaveOptions(opts SaveOptions) (*CaptureSettingsView, error) {
	if e.deps.SaveSettings == nil {
		return nil, ErrSaveUnsupported
	}
	clean, err := ValidateSaveOptions(opts)
	if err != nil {
		return nil, err
	}
	if err := e.deps.SaveSettings(clean); err != nil {
		return nil, err
	}
	e.logf("info", "截图设置已保存（保存时复制=%v，指针入图=%v，记住选区=%v，文字识别后端=%q）", clean.CopyOnSave, clean.IncludeCursor, clean.RememberSelection, clean.OCRChoice)
	return e.settingsView(), nil
}

// ValidateSaveOptions 校验设置页提交上来的取值：保存目录要么留空（每次弹对话框），要么是合法的绝对路径。
// 不检查目录是否存在——保存时会按需建出来（手输一个还没建的目录是常有的事）。
func ValidateSaveOptions(opts SaveOptions) (SaveOptions, error) {
	out := opts
	out.SaveDir = strings.TrimSpace(opts.SaveDir)
	choice, err := ValidateOCRChoice(opts.OCRChoice)
	if err != nil {
		return out, err
	}
	out.OCRChoice = choice
	if out.SaveDir == "" {
		return out, nil
	}
	if !utf8.ValidString(out.SaveDir) || len(out.SaveDir) > saveDirMax || strings.ContainsRune(out.SaveDir, 0) {
		return out, errors.New("保存目录不是合法的路径")
	}
	if !filepath.IsAbs(out.SaveDir) {
		return out, ErrSaveDirRelative
	}
	return out, nil
}

// ValidateOCRChoice 校验设置页下拉选上来的后端名：留空 = 用槽里的第一个；非空时得像个名字。
// 不检查它是否还在槽里——外部工具那边删了这家时，调用按「没选」落到槽里的第一个，设置页下拉也会回显到第一个。
func ValidateOCRChoice(choice string) (string, error) {
	if strings.ContainsFunc(choice, unicode.IsControl) {
		return "", errors.New("文字识别的后端名不是合法的名字")
	}
	if len(strings.TrimSpace(choice)) > ocrChoiceMax {
		return "", errors.New("文字识别的后端名过长")
	}
	return strings.TrimSpace(choice), nil
}

// minRestore 是选区被记住 / 恢复的最小边长（物理像素）：分辨率变小后钳到屏内只剩一条边的不算选区。
const minRestore = 8

// NormalizeSelection 归一记住的选区：没有面积、或数值离谱（config.json 可以手改）的一律当没截过。
func NormalizeSelection(sel *CaptureSelection) *CaptureSelection {
	if sel == nil || sel.Device == "" || sel.Width < minRestore || sel.Height < minRestore {
		return nil
	}
	if !bounded(sel.X) || !bounded(sel.Y) || !bounded(sel.Width) || !bounded(sel.Height) {
		return nil
	}
	return sel
}

// bounded 判一个坐标分量是不是还像话：远大于任何显示器尺寸的只可能是坏数据。
func bounded(v int) bool {
	const limit = 1 << 40
	return v >= -limit && v <= limit
}

// NormalizeHotkey 把热键写法归一成 Wails 加速器：修饰键按 Ctrl → Alt → Shift → Super 固定排序、
// 按键大写；不合法返回空串。只认「修饰键 + 字母 / 数字 / F1–F24」，或裸 F 键——
// 裸字母 / 数字会被全局抢占，一个应用没理由这么做。词表在 internal/keyaccel（与全局热键共用）。
func NormalizeHotkey(accel string) string {
	return keyaccel.Normalize(accel)
}
