package aitransport

// responses_conflict.go：Responses 工具调用重复快照的等价判定与冲突诊断。
// 参数按 JSON 语义比较（忽略对象键顺序、空白与等价数字写法）；诊断日志只写
// 冲突字段、事件来源和参数的规模/摘要，绝不落参数原文。

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"strings"
)

const responsesCallConflictText = "Responses 同一工具调用对应不同输出项或参数，未执行"

type responsesConflictDetail struct {
	field  string
	from   string
	to     string
	oldVal string
	newVal string
}

type responsesCallConflictError struct {
	details []responsesConflictDetail
}

func (e *responsesCallConflictError) Error() string { return responsesCallConflictText }

// Diagnostic 返回不携带参数原文的冲突摘要，供应用日志定位。
func (e *responsesCallConflictError) Diagnostic() string {
	const limit = 8
	parts := make([]string, 0, len(e.details))
	for i, d := range e.details {
		if i == limit {
			parts = append(parts, fmt.Sprintf("其余 %d 条省略", len(e.details)-limit))
			break
		}
		from := d.from
		if from == "" {
			from = "未知"
		}
		if d.field == "arguments" {
			parts = append(parts, fmt.Sprintf("字段=arguments，来源 %s→%s；%s", from, d.to, argsDiffSummary(d.oldVal, d.newVal)))
			continue
		}
		parts = append(parts, fmt.Sprintf("字段=%s，来源 %s→%s；%q→%q", d.field, from, d.to, clipForLog(d.oldVal), clipForLog(d.newVal)))
	}
	return strings.Join(parts, " | ")
}

// responsesArgsEquivalent 判断两次快照给出的参数是否为同一个 JSON 值。
// 兼容网关常见重排对象键、调整空白或改写数字/转义形式；非 JSON 文本不做语义归一。
func responsesArgsEquivalent(a, b string) bool {
	if a == b {
		return true
	}
	va, okA := decodeJSONValue(a)
	vb, okB := decodeJSONValue(b)
	if !okA || !okB {
		return false
	}
	return jsonValueEqual(va, vb)
}

func decodeJSONValue(s string) (any, bool) {
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, false
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, false
	}
	return value, true
}

func jsonValueEqual(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case json.Number:
		y, ok := b.(json.Number)
		if !ok {
			return false
		}
		ra, okA := safeJSONNumberRat(string(x))
		rb, okB := safeJSONNumberRat(string(y))
		if okA && okB {
			return ra.Cmp(rb) == 0
		}
		return x == y
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for i := range x {
			if !jsonValueEqual(x[i], y[i]) {
				return false
			}
		}
		return true
	case map[string]any:
		y, ok := b.(map[string]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for k, xv := range x {
			yv, exists := y[k]
			if !exists || !jsonValueEqual(xv, yv) {
				return false
			}
		}
		return true
	}
	return false
}

// safeJSONNumberRat 把 JSON 数字转成精确有理数；超长数字或超大指数退回原串比较，
// 避免为诊断之外的随手比较分配巨量内存。
func safeJSONNumberRat(s string) (*big.Rat, bool) {
	if len(s) > 64 {
		return nil, false
	}
	if i := strings.IndexAny(s, "eE"); i >= 0 {
		exp := strings.TrimLeft(s[i+1:], "+-")
		if len(exp) > 3 {
			return nil, false
		}
	}
	return new(big.Rat).SetString(s)
}

func argsDiffSummary(oldArgs, newArgs string) string {
	summary := fmt.Sprintf("旧[%s] 新[%s]", argsDiagSummary(oldArgs), argsDiagSummary(newArgs))
	oldVal, okOld := decodeJSONValue(oldArgs)
	newVal, okNew := decodeJSONValue(newArgs)
	if !okOld || !okNew {
		return summary
	}
	return summary + "；" + jsonDiffShape(oldVal, newVal)
}

// argsDiagSummary 只输出合法性、长度与摘要，不输出参数内容。
func argsDiagSummary(args string) string {
	if args == "" {
		return "空串"
	}
	validity := "非合法JSON"
	if json.Valid([]byte(strings.TrimSpace(args))) {
		validity = "JSON合法"
	}
	sum := sha256.Sum256([]byte(args))
	return fmt.Sprintf("%s len=%d sha256=%x", validity, len(args), sum[:4])
}

func jsonDiffShape(a, b any) string {
	switch x := a.(type) {
	case map[string]any:
		y, ok := b.(map[string]any)
		if !ok {
			return fmt.Sprintf("类型不同 %s→%s", jsonTypeName(a), jsonTypeName(b))
		}
		added, removed, changed := 0, 0, 0
		for k, xv := range x {
			yv, exists := y[k]
			switch {
			case !exists:
				removed++
			case !jsonValueEqual(xv, yv):
				changed++
			}
		}
		for k := range y {
			if _, exists := x[k]; !exists {
				added++
			}
		}
		if added+removed+changed == 0 {
			return "对象语义相同"
		}
		return fmt.Sprintf("对象键 +%d/-%d/~%d", added, removed, changed)
	case []any:
		y, ok := b.([]any)
		if !ok {
			return fmt.Sprintf("类型不同 %s→%s", jsonTypeName(a), jsonTypeName(b))
		}
		changed := 0
		for i := 0; i < len(x) && i < len(y); i++ {
			if !jsonValueEqual(x[i], y[i]) {
				changed++
			}
		}
		return fmt.Sprintf("数组长度 %d→%d，同位不同=%d", len(x), len(y), changed)
	default:
		if jsonTypeName(a) == jsonTypeName(b) {
			return "同类型值不同：" + jsonTypeName(a)
		}
		return fmt.Sprintf("类型不同 %s→%s", jsonTypeName(a), jsonTypeName(b))
	}
}

func jsonTypeName(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case bool:
		return "bool"
	case string:
		return "string"
	case json.Number:
		return "number"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	}
	return "unknown"
}

func clipForLog(s string) string {
	const maxRunes = 80
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}
