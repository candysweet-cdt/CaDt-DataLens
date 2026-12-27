// ocr.go：文字识别——把一张截图（连同标注）交给宿主注入的识别函数，识别出的文本按不可猜的
// token 存在内存里，结果窗经绑定取文本。
//
// 引擎不认识外部工具：选哪家后端、怎么调 MCP 是宿主的事（New(Deps) 注入；没注入一律报
// ErrOCRUnsupported）。用哪一家是设置页的下拉选的（Settings.OCRChoice，记的是 ocr 槽里的后端名），宿主据此排先后。
// 受理后立即返回，识别在后台做——要几秒到几十秒，遮罩不该等它。
// 开结果窗（OCRReady）与失败通知（OCRFailed）也都交给宿主。用户点「文字识别」就是这一次的授权：
// 图只会发给设置里选的那家（或槽里的第一个），按钮上写明了去向。
package screencap

import (
	"bytes"
	"context"
	"errors"
	"image/png"
	"strings"
)

// OCRTokenPrefix 是文字识别结果 token 的前缀（后面跟十六进制随机串）。
const OCRTokenPrefix = "ocr"

// ocrKeep 是内存里最多留几份识别结果：结果窗关了再开不常见，留几份够用，文本可能很大。
const ocrKeep = 8

// ErrOCRUnsupported 当前宿主不支持文字识别（没配置 OCR 外部工具，或平台不支持）。
var ErrOCRUnsupported = errors.New("没有配置文字识别的外部工具（应用页面 → 外部工具 → OCR）")

// OCR 受理一次文字识别：dataURL 是页面合成的选区图（PNG）。校验后交给宿主在后台识别，立即返回。
func (e *Engine) OCR(dataURL string) error {
	if e.deps.OCR == nil {
		return ErrOCRUnsupported
	}
	pngData, err := DecodeDataURL(dataURL)
	if err != nil {
		return err
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(pngData))
	if err != nil {
		return errors.New("截图不是有效的 PNG")
	}
	if cfg.Width < 1 || cfg.Height < 1 || int64(cfg.Width)*int64(cfg.Height) > maxPixels {
		return errors.New("截图尺寸无效")
	}
	token := OCRTokenPrefix + newToken(12)
	e.logf("info", "文字识别：受理 %dx%d", cfg.Width, cfg.Height)
	go e.runOCR(context.Background(), token, pngData)
	return nil
}

// runOCR 后台识别：用设置里选的那家后端（空 = 槽里的第一个）；成功把文本入仓并通知宿主开结果窗，失败通知宿主。
func (e *Engine) runOCR(ctx context.Context, token string, pngData []byte) {
	text, err := e.deps.OCR(ctx, e.ocrChoice(), pngData)
	if err != nil {
		e.logf("warn", "文字识别失败：%v", err)
		if e.deps.OCRFailed != nil {
			e.deps.OCRFailed(err)
		}
		return
	}
	e.mu.Lock()
	if e.ocrTexts == nil {
		e.ocrTexts = map[string]string{}
	}
	e.ocrTexts[token] = text
	e.ocrOrder = append(e.ocrOrder, token)
	for len(e.ocrOrder) > ocrKeep {
		delete(e.ocrTexts, e.ocrOrder[0])
		e.ocrOrder = e.ocrOrder[1:]
	}
	e.mu.Unlock()
	e.logf("info", "文字识别：完成，%d 字符", len([]rune(text)))
	if e.deps.OCRReady != nil {
		e.deps.OCRReady(token)
	}
}

// OCRText 结果窗按 token 取识别出的文本；token 无效或已被淘汰报错。
func (e *Engine) OCRText(token string) (string, error) {
	if !strings.HasPrefix(token, OCRTokenPrefix) {
		return "", errors.New("识别结果的标识无效")
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	text, ok := e.ocrTexts[token]
	if !ok {
		return "", errors.New("识别结果已失效")
	}
	return text, nil
}

// OCRBackend 是文字识别可选的一个后端（设置页下拉的一项）。
type OCRBackend struct {
	Name  string `json:"name"`
	Label string `json:"label"`
}

// OCRInfo 是文字识别后端的现状：工具条据 Label 决定出不出「文字识别」并写明去向，设置页据
// Choice / Backends 回显下拉。
type OCRInfo struct {
	// Choice 是落定后的后端名（设置里选的；没选或选的那家已不在槽里 = 槽里的第一个）；空 = 没配置。
	Choice string `json:"choice"`
	// Label 是 Choice 的可读名（「来源/工具」）；空 = 没配置。
	Label string `json:"label"`
	// Backends 是 ocr 槽里配置的全部后端，按槽内顺序（设置页下拉的选项）。
	Backends []OCRBackend `json:"backends"`
}

// OCRInfo 给出文字识别后端的现状：按设置里选的那家（Settings.OCRChoice）问宿主。没注入依赖时全空。
func (e *Engine) OCRInfo() OCRInfo {
	if e.deps.OCR == nil || e.deps.OCRInfo == nil {
		return OCRInfo{}
	}
	info := e.deps.OCRInfo(e.ocrChoice())
	info.Label = strings.TrimSpace(info.Label)
	if info.Label == "" && len(info.Backends) == 0 {
		return OCRInfo{}
	}
	return info
}

// ocrChoice 是设置里选的后端名（已去空白）。宿主落盘前都归一过，这里再收一次：手改的 config.json 也走这条。
func (e *Engine) ocrChoice() string {
	return strings.TrimSpace(e.deps.LoadSettings().OCRChoice)
}
