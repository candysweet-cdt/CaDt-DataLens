// webmt.go：免费匿名机翻（Google gtx / Bing translator）——translate 能力槽的内置实现。
//
// 两种引擎都用 aigen.HTTPRequest 发请求（https-only、超时、体积上限共用一套加固）。
// 被限流 / 拒绝时如实报错，不静默回退到另一个引擎（方案 §五：不静默回退）。
package webmt

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"datalens/internal/aigen"
)

// Result 一次翻译结果。
type Result struct {
	Text         string `json:"text"`
	Engine       string `json:"engine"`
	SourceLang   string `json:"sourceLang"`
	TargetLang   string `json:"targetLang"`
	DetectedLang string `json:"detectedLang,omitempty"`
}

const maxInputRunes = 5000

// Translate 调指定引擎翻译。engine: webmt-google | webmt-bing。
func Translate(text, targetLang, sourceLang, engine, version string) (Result, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return Result{}, fmt.Errorf("待翻译文本为空")
	}
	if len([]rune(text)) > maxInputRunes {
		return Result{}, fmt.Errorf("文本超过 %d 字，请分段后再试", maxInputRunes)
	}
	target := normalizeLang(targetLang)
	if target == "" {
		return Result{}, fmt.Errorf("缺少目标语言（如 zh-CN / en）")
	}
	source := normalizeLang(sourceLang)
	if source == "" {
		source = "auto"
	}
	engine = strings.ToLower(strings.TrimSpace(engine))
	if engine == "" {
		engine = "webmt-google"
	}
	switch engine {
	case "webmt-google", "google":
		return translateGoogle(text, source, target, version)
	case "webmt-bing", "bing":
		return translateBing(text, source, target, version)
	default:
		return Result{}, fmt.Errorf("未知机翻引擎：%s", engine)
	}
}

func normalizeLang(raw string) string {
	raw = strings.TrimSpace(strings.ReplaceAll(raw, "_", "-"))
	if raw == "" {
		return ""
	}
	parts := strings.Split(raw, "-")
	out := strings.ToLower(parts[0])
	if len(parts) > 1 && len(parts[1]) == 2 {
		out += "-" + strings.ToUpper(parts[1])
	}
	return out
}

// translateGoogle：translate.googleapis.com 的 gtx 接口（GET，返回嵌套数组）。
func translateGoogle(text, source, target, version string) (Result, error) {
	query := url.Values{}
	query.Set("client", "gtx")
	query.Set("sl", source)
	query.Set("tl", target)
	query.Set("dt", "t")
	query.Set("q", text)
	endpoint := "https://translate.googleapis.com/translate_a/single?" + query.Encode()
	spec := aigen.HTTPSpec{URL: endpoint, Method: "GET", TimeoutSec: 30, MaxBytes: 2 << 20}
	resp := aigen.HTTPRequest(mustJSON(spec), version)
	if resp.Error != "" {
		return Result{}, fmt.Errorf("Google 翻译请求失败：%s", resp.Error)
	}
	if resp.Status == 429 {
		return Result{}, fmt.Errorf("Google 翻译被限流（HTTP 429），请稍后再试")
	}
	if resp.Status < 200 || resp.Status >= 300 {
		return Result{}, fmt.Errorf("Google 翻译返回 HTTP %d", resp.Status)
	}
	var payload []any
	if err := json.Unmarshal([]byte(resp.Body), &payload); err != nil || len(payload) == 0 {
		return Result{}, fmt.Errorf("Google 翻译响应无法解析（可能被拒绝）")
	}
	var out strings.Builder
	if segments, ok := payload[0].([]any); ok {
		for _, raw := range segments {
			segment, _ := raw.([]any)
			if len(segment) > 0 {
				if value, ok := segment[0].(string); ok {
					out.WriteString(value)
				}
			}
		}
	}
	text2 := strings.TrimSpace(out.String())
	if text2 == "" {
		return Result{}, fmt.Errorf("Google 翻译没有返回文本（可能被拒绝）")
	}
	detected := ""
	if len(payload) > 2 {
		if value, ok := payload[2].(string); ok {
			detected = value
		}
	}
	return Result{Text: text2, Engine: "webmt-google", SourceLang: source, TargetLang: target, DetectedLang: detected}, nil
}

var (
	bingIGRe   = regexp.MustCompile(`IG:"([^"]+)"`)
	bingKeyRe  = regexp.MustCompile(`params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)"`)
	bingRespRe = regexp.MustCompile(`"translations"\s*:\s*\[\s*\{\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"`)
)

// translateBing：先取反滥用 token，再 POST ttranslatev3。限流 / 人机校验时如实报错。
func translateBing(text, source, target, version string) (Result, error) {
	page := aigen.HTTPRequest(mustJSON(aigen.HTTPSpec{
		URL: "https://www.bing.com/translator", Method: "GET", TimeoutSec: 30, MaxBytes: 4 << 20,
	}), version)
	if page.Error != "" {
		return Result{}, fmt.Errorf("Bing 翻译页请求失败：%s", page.Error)
	}
	if page.Status < 200 || page.Status >= 300 {
		return Result{}, fmt.Errorf("Bing 翻译页返回 HTTP %d（可能被限流）", page.Status)
	}
	ig := firstGroup(bingIGRe, page.Body)
	key := ""
	token := ""
	if match := bingKeyRe.FindStringSubmatch(page.Body); len(match) == 3 {
		key, token = match[1], match[2]
	}
	if ig == "" || key == "" || token == "" {
		return Result{}, fmt.Errorf("Bing 翻译未返回可用的反滥用凭据（可能被限流或要求人机校验）")
	}
	if source == "auto" {
		source = ""
	}
	form := url.Values{}
	form.Set("fromLang", sourceOrAuto(source))
	form.Set("text", text)
	form.Set("to", target)
	form.Set("token", token)
	form.Set("key", key)
	endpoint := "https://www.bing.com/ttranslatev3?isVertical=1&IG=" + url.QueryEscape(ig) + "&IID=translator.5028.1"
	resp := aigen.HTTPRequest(mustJSON(aigen.HTTPSpec{
		URL: endpoint, Method: "POST",
		Headers:    map[string]string{"Content-Type": "application/x-www-form-urlencoded"},
		Body:       form.Encode(),
		TimeoutSec: 30, MaxBytes: 2 << 20,
	}), version)
	if resp.Error != "" {
		return Result{}, fmt.Errorf("Bing 翻译请求失败：%s", resp.Error)
	}
	if resp.Status == 429 {
		return Result{}, fmt.Errorf("Bing 翻译被限流（HTTP 429），请稍后再试")
	}
	if resp.Status < 200 || resp.Status >= 300 {
		return Result{}, fmt.Errorf("Bing 翻译返回 HTTP %d", resp.Status)
	}
	match := bingRespRe.FindStringSubmatch(resp.Body)
	if len(match) < 2 {
		return Result{}, fmt.Errorf("Bing 翻译没有返回文本（可能被限流或要求人机校验）")
	}
	decoded := match[1]
	decoded = strings.ReplaceAll(decoded, `\n`, "\n")
	decoded = strings.ReplaceAll(decoded, `\"`, `"`)
	decoded = strings.ReplaceAll(decoded, `\\`, `\`)
	if strings.TrimSpace(decoded) == "" {
		return Result{}, fmt.Errorf("Bing 翻译返回了空文本")
	}
	return Result{Text: decoded, Engine: "webmt-bing", SourceLang: sourceOrAuto(source), TargetLang: target}, nil
}

func sourceOrAuto(source string) string {
	if strings.TrimSpace(source) == "" {
		return "auto-detect"
	}
	return source
}

func firstGroup(re *regexp.Regexp, text string) string {
	if match := re.FindStringSubmatch(text); len(match) > 1 {
		return match[1]
	}
	return ""
}

func mustJSON(value any) string {
	raw, _ := json.Marshal(value)
	return string(raw)
}
