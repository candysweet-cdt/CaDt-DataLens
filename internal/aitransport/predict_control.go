package aitransport

// predict_control.go：模型目录 v2 的思考控制（主请求 + 预测）。
//
// 把「当前协议对该模型的思考能力」收敛成一个包内动作（omit / disable(off) / effort(level)）：
// 构造最终请求时算一次，落字段（主请求与预测共用）与校验共用同一决策结果，校验再独立比对
// 实际请求体的四键投影。v1 请求（CatalogControl == nil）仍走原有 predictOffFragment /
// predictEffort 规则，行为不变；v2 的非法投影直接拒绝构造，不降回 v1 猜测。

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"sort"
	"strings"
)

const (
	catalogControlVersion = 2

	// CatalogEffort* 是能力投影里 effort 支持状态的三态枚举。
	CatalogEffortSupported   = "supported"
	CatalogEffortUnsupported = "unsupported"
	CatalogEffortUnknown     = "unknown"

	// CatalogOff* 是各协议的显式关闭思考编码（见方案 §2.2 控制语义表）。
	CatalogOffEffortNone          = "effort.none"
	CatalogOffThinkingDisabled    = "thinking.disabled"
	CatalogOffEnableThinkingFalse = "enable_thinking.false"
	CatalogOffForbidden           = "forbidden"
)

// thinkingControlKeys 是思考控制涉及的四个顶层请求体键（on/off 编码都只落在它们上）。
var thinkingControlKeys = []string{"thinking", "enable_thinking", "reasoning_effort", "reasoning"}

type thinkingActionKind int

const (
	thinkingActionOmit thinkingActionKind = iota
	thinkingActionDisable
	thinkingActionEffort
)

// thinkingAction 是一次请求计算出的思考动作：fields 是最终要写入请求体顶层的四键投影
// （omit 时为 nil）。kind/off/effort 只用于日志与降级缓存键。
type thinkingAction struct {
	kind   thinkingActionKind
	off    string
	effort string
	fields map[string]any
}

// signature 返回动作与参数值的稳定签名（供预测兼容缓存键使用）。
func (a thinkingAction) signature() string {
	if len(a.fields) == 0 {
		return "omit"
	}
	keys := make([]string, 0, len(a.fields))
	for key := range a.fields {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var builder strings.Builder
	builder.WriteString("fields")
	for _, key := range keys {
		raw, err := json.Marshal(a.fields[key])
		if err != nil {
			continue
		}
		builder.WriteByte('|')
		builder.WriteString(key)
		builder.WriteByte('=')
		builder.Write(raw)
	}
	return builder.String()
}

// catalogLevelIndex 返回档位在 predictEffortOrder 里的位置（none=0）；未知返回 -1。
func catalogLevelIndex(level string) int {
	for index, id := range predictEffortOrder {
		if id == level {
			return index
		}
	}
	return -1
}

// validateCatalogControl 校验 v2 能力投影与实际请求一致：版本、revision、协议白名单、
// 模型、effort 三态、档位顺序（有序、去重、不含 none）与 off 枚举。非法投影拒绝构造，
// 不降回 v1 猜测。
func validateCatalogControl(control *CatalogControl, cfg Config) error {
	if control == nil {
		return nil
	}
	if control.Version != catalogControlVersion {
		return fmt.Errorf("模型能力投影版本无效：%d", control.Version)
	}
	if control.Revision < 1 {
		return fmt.Errorf("模型能力投影 revision 无效：%d", control.Revision)
	}
	protocol := strings.ToLower(strings.TrimSpace(control.Protocol))
	switch protocol {
	case "openai", "responses", "anthropic":
	default:
		return fmt.Errorf("模型能力投影协议无效：%s", control.Protocol)
	}
	if protocol != ProviderName(cfg) {
		return fmt.Errorf("模型能力投影协议与请求不一致：%s（请求为 %s）", protocol, ProviderName(cfg))
	}
	if control.Model != cfg.Model {
		return fmt.Errorf("模型能力投影模型与请求不一致：%s（请求为 %s）", control.Model, cfg.Model)
	}
	switch control.Effort {
	case CatalogEffortSupported, CatalogEffortUnsupported, CatalogEffortUnknown:
	default:
		return fmt.Errorf("模型能力投影档位支持状态无效：%s", control.Effort)
	}
	if len(control.Levels) > 0 {
		if control.Effort != CatalogEffortSupported {
			return errors.New("模型能力投影档位数组与支持状态不一致")
		}
		if protocol == "anthropic" {
			return errors.New("模型能力投影：Anthropic 协议不支持档位数组")
		}
		prev := 0
		for _, level := range control.Levels {
			index := catalogLevelIndex(level)
			if index <= 0 {
				return fmt.Errorf("模型能力投影包含无效档位：%s", level)
			}
			if index <= prev {
				return fmt.Errorf("模型能力投影档位顺序无效：%s", level)
			}
			prev = index
		}
	}
	switch control.Off {
	case "", CatalogOffEffortNone, CatalogOffThinkingDisabled, CatalogOffEnableThinkingFalse, CatalogOffForbidden:
	default:
		return fmt.Errorf("模型能力投影关闭编码无效：%s", control.Off)
	}
	if protocol != "anthropic" && (control.Thinking != nil || control.Budget != nil) {
		return errors.New("模型能力投影：thinking/budget 只适用于 Anthropic 协议")
	}
	return nil
}

// catalogOffEncoding 按协议把 off 编码翻译成请求体四键片段（每次返回新 map）；
// 返回 false 表示当前协议不支持该编码（含 forbidden / 空串 / 跨协议编码）。
func catalogOffEncoding(provider ProviderKind, off string) (map[string]any, bool) {
	switch off {
	case CatalogOffEffortNone:
		switch provider {
		case ProviderOpenAI:
			return map[string]any{"reasoning_effort": "none"}, true
		case ProviderResponses:
			return map[string]any{"reasoning": map[string]any{"effort": "none"}}, true
		}
	case CatalogOffThinkingDisabled:
		switch provider {
		case ProviderOpenAI, ProviderAnthropic:
			return map[string]any{"thinking": map[string]any{"type": "disabled"}}, true
		}
	case CatalogOffEnableThinkingFalse:
		if provider == ProviderOpenAI {
			return map[string]any{"enable_thinking": false}, true
		}
	}
	return nil, false
}

// catalogEffortFields 按协议把档位写进四键投影。
func catalogEffortFields(provider ProviderKind, level string) map[string]any {
	if provider == ProviderResponses {
		return map[string]any{"reasoning": map[string]any{"effort": level}}
	}
	return map[string]any{"reasoning_effort": level}
}

// predictThinkingAction 计算一次预测请求的思考动作。v1（CatalogControl == nil）走原规则；
// v2 先验证投影，再按 §4.2 决策表：noThinkingParam → omit；off 是当前协议支持的显式关闭编码
// → disable(off)；Chat / Responses 有非空已验证 levels → effort(levels[0])；其余 omit。
func predictThinkingAction(cfg Config, provider ProviderKind) (thinkingAction, error) {
	if cfg.CatalogControl == nil {
		return predictThinkingActionV1(cfg, provider), nil
	}
	if err := validateCatalogControl(cfg.CatalogControl, cfg); err != nil {
		return thinkingAction{}, err
	}
	control := cfg.CatalogControl
	if cfg.noThinkingParam {
		return thinkingAction{kind: thinkingActionOmit}, nil
	}
	if fields, ok := catalogOffEncoding(provider, control.Off); ok {
		return thinkingAction{kind: thinkingActionDisable, off: control.Off, fields: fields}, nil
	}
	if (provider == ProviderOpenAI || provider == ProviderResponses) && len(control.Levels) > 0 {
		level := control.Levels[0]
		return thinkingAction{
			kind:   thinkingActionEffort,
			effort: level,
			fields: catalogEffortFields(provider, level),
		}, nil
	}
	return thinkingAction{kind: thinkingActionOmit}, nil
}

// predictThinkingActionV1 是旧路径：显式关闭片段（ThinkingOff）优先于档位规则，
// 档位表含 none 或未知时走通用关思考（predictThinkingOffFields），有档位不含 none 取最低档。
func predictThinkingActionV1(cfg Config, provider ProviderKind) thinkingAction {
	if cfg.noThinkingParam {
		return thinkingAction{kind: thinkingActionOmit}
	}
	if off := predictOffFragment(cfg); len(off) > 0 {
		return thinkingAction{kind: thinkingActionDisable, fields: off}
	}
	if provider == ProviderAnthropic {
		return thinkingAction{kind: thinkingActionOmit}
	}
	effort := predictEffort(cfg)
	if effort == "none" {
		fields := predictThinkingOffFields(provider, cfg.Model)
		if len(fields) == 0 {
			return thinkingAction{kind: thinkingActionOmit}
		}
		return thinkingAction{kind: thinkingActionDisable, fields: fields}
	}
	return thinkingAction{
		kind:   thinkingActionEffort,
		effort: effort,
		fields: catalogEffortFields(provider, effort),
	}
}

// clearThinkingControlKeys 清掉请求体顶层的四个思考控制键（补丁后统一先清再写）。
func clearThinkingControlKeys(payload map[string]any) {
	for _, key := range thinkingControlKeys {
		delete(payload, key)
	}
}

// writeThinkingAction 清掉四键后按动作写一次：omit 时四键全缺。
func writeThinkingAction(payload map[string]any, action thinkingAction) {
	clearThinkingControlKeys(payload)
	for key, value := range action.fields {
		payload[key] = value
	}
}

// thinkingProjection 取请求体顶层的四键投影（不含的键缺省）。
func thinkingProjection(payload map[string]any) map[string]any {
	out := make(map[string]any, len(thinkingControlKeys))
	for _, key := range thinkingControlKeys {
		if value, ok := payload[key]; ok {
			out[key] = value
		}
	}
	return out
}

// validateThinkingProjection 独立比对实际请求体四键投影与动作预期（精确相等，含嵌套与 false）。
func validateThinkingProjection(payload map[string]any, action thinkingAction) error {
	got := thinkingProjection(payload)
	want := action.fields
	if len(want) == 0 {
		if len(got) != 0 {
			return fmt.Errorf("预测请求应省略思考参数，实际带了 %v", sortedThinkingKeys(got))
		}
		return nil
	}
	if !reflect.DeepEqual(got, want) {
		return fmt.Errorf("预测请求思考参数与决策不一致（实际 %v）", sortedThinkingKeys(got))
	}
	return nil
}

func sortedThinkingKeys(values map[string]any) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// thinkingKeyIntent 把四键中的一个值归类为「关闭」或「开启」。未知形态按开启处理（保守）。
func thinkingKeyIntent(key string, value any) (off bool, on bool) {
	switch key {
	case "thinking":
		if block, ok := value.(map[string]any); ok {
			if kind, _ := block["type"].(string); strings.EqualFold(kind, "disabled") {
				return true, false
			}
			return false, true
		}
		if enabled, ok := value.(bool); ok {
			if !enabled {
				return true, false
			}
			return false, true
		}
		return false, true
	case "enable_thinking":
		if enabled, ok := value.(bool); ok {
			return !enabled, enabled
		}
		return false, true
	case "reasoning_effort":
		if effort, ok := value.(string); ok && strings.EqualFold(strings.TrimSpace(effort), "none") {
			return true, false
		}
		return false, true
	case "reasoning":
		if block, ok := value.(map[string]any); ok {
			if effort, ok := block["effort"].(string); ok && strings.EqualFold(strings.TrimSpace(effort), "none") {
				return true, false
			}
		}
		return false, true
	}
	return false, false
}

// applyMainControl 在主请求体（含补丁）构造后应用 v2 能力投影：
// 验证投影、禁止 v1 猜测回退、按意图编码显式关闭，并检查四键互斥与 noThinkingParam。
func applyMainControl(payload map[string]any, provider ProviderKind, cfg Config) error {
	control := cfg.CatalogControl
	if control == nil {
		return nil
	}
	if err := validateCatalogControl(control, cfg); err != nil {
		return err
	}
	if cfg.CatalogOffRequested && cfg.Thinking {
		return errors.New("主请求不能同时显式关闭与开启思考")
	}
	if cfg.Thinking && control.Thinking != nil && !*control.Thinking {
		return errors.New("模型能力投影声明不支持扩展思考")
	}
	if cfg.CatalogOffRequested {
		if cfg.noThinkingParam {
			if len(thinkingProjection(payload)) != 0 {
				return errors.New("主请求降级后不得携带思考参数")
			}
			return nil
		}
		encoding, ok := catalogOffEncoding(provider, control.Off)
		if !ok {
			return fmt.Errorf("模型能力投影未声明当前协议的显式关闭编码：%s", control.Off)
		}
		for _, key := range thinkingControlKeys {
			value, has := payload[key]
			if !has {
				continue
			}
			want, expected := encoding[key]
			if !expected {
				return fmt.Errorf("主请求显式关闭思考时不得同时下发开启参数：%s", key)
			}
			if !reflect.DeepEqual(value, want) {
				return fmt.Errorf("主请求显式关闭思考与请求体既有字段冲突：%s", key)
			}
		}
		for key, value := range encoding {
			payload[key] = value
		}
		return nil
	}
	if cfg.noThinkingParam {
		if len(thinkingProjection(payload)) != 0 {
			return errors.New("主请求降级后不得携带思考参数")
		}
		return nil
	}
	return validateMainThinkingPayload(payload, provider)
}

// validateMainThinkingPayload 检查 v2 主请求未显式关闭时的四键互斥（不得同时出现关闭与
// 开启意图）；Anthropic（Messages）只允许 thinking 这一个键。
// 不按投影 levels / effort 限制用户手动选择的档位：openai 原生模式与 custom 显式映射的
// 优先级高于目录（方案 §2.2），主请求服从用户意图；预测仍由 predictThinkingAction 按投影
// levels / off 独立决定动作（§4.2）。
func validateMainThinkingPayload(payload map[string]any, provider ProviderKind) error {
	hasOff, hasOn := false, false
	for _, key := range thinkingControlKeys {
		value, ok := payload[key]
		if !ok {
			continue
		}
		if provider == ProviderAnthropic {
			if key != "thinking" {
				return fmt.Errorf("Anthropic 主请求不得携带字段：%s", key)
			}
			block, ok := value.(map[string]any)
			if !ok {
				return errors.New("Anthropic 主请求 thinking 字段格式无效")
			}
			kind, _ := block["type"].(string)
			switch strings.ToLower(strings.TrimSpace(kind)) {
			case "disabled":
				hasOff = true
			case "enabled", "adaptive":
				hasOn = true
			default:
				return fmt.Errorf("Anthropic 主请求 thinking.type 无效：%v", block["type"])
			}
			continue
		}
		off, on := thinkingKeyIntent(key, value)
		if off {
			hasOff = true
		}
		if on {
			hasOn = true
		}
	}
	if hasOff && hasOn {
		return errors.New("主请求不得同时下发关闭与开启思考参数")
	}
	return nil
}

// aiRejectsThinkingFields 判断 4xx（400/422）错误体是否明确点名本次实际下发的思考字段
// （thinking / enable_thinking / reasoning_effort / reasoning.effort 及等价提示）。
func aiRejectsThinkingFields(code int, body []byte, fields map[string]any) bool {
	if code != 400 && code != 422 {
		return false
	}
	if len(fields) == 0 {
		return false
	}
	text := strings.ToLower(aiStatusErrorBodyText(code, body))
	tokens := []string{}
	for key := range fields {
		switch key {
		case "thinking":
			tokens = append(tokens, "thinking")
		case "enable_thinking":
			tokens = append(tokens, "enable_thinking")
		case "reasoning_effort":
			tokens = append(tokens, "reasoning_effort", "reasoning.effort", "reasoning")
		case "reasoning":
			tokens = append(tokens, "reasoning.effort", "reasoning")
		}
	}
	for _, token := range tokens {
		if strings.Contains(text, token) {
			return true
		}
	}
	return false
}

// mainThinkingSentFields 返回 v2 主请求本次实际会下发的显式关闭编码字段；未显式关闭或
// 已降级时返回 nil（降级后不再触发思考字段降级，对应「omit 不再触发」）。
func mainThinkingSentFields(cfg Config) map[string]any {
	if cfg.CatalogControl == nil || !cfg.CatalogOffRequested || cfg.noThinkingParam || cfg.Thinking {
		return nil
	}
	fields, ok := catalogOffEncoding(ProviderOf(cfg), cfg.CatalogControl.Off)
	if !ok {
		return nil
	}
	return fields
}

// predictRejectsThinkingAction 判断本次 4xx 是否应触发「去掉思考字段重发一次」的兼容降级：
// 只在本次确实发了动作（非 omit）且错误明确点名字段时成立；omit 不再触发。
func predictRejectsThinkingAction(code int, body []byte, action thinkingAction) bool {
	if action.kind == thinkingActionOmit || len(action.fields) == 0 {
		return false
	}
	return aiRejectsThinkingFields(code, body, action.fields)
}
