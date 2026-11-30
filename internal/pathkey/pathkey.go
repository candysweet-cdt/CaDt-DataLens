// Package pathkey：路径比对键的唯一真源——把分隔符与大小写折平，
// 让 `D:\ws` 与 `d:/ws/` 在比对时是同一个键。
//
// 只做字符级折叠，不碰语义：去尾斜杠、去前导 `./`、剥 `.` 段这些各自的口径
// 留给调用方（windowreg 去尾斜杠；cognition 先走 NormalizeRelPath 再折）。
// 共用一个字符级实现，口径差异仍然看得见，也不会再出现两套大小写/分隔符规则。
package pathkey

import (
	"strings"
	"unicode"
)

// Fold 把反斜杠折成正斜杠并统一小写。
// 逐 rune 处理而不是先 ReplaceAll 再 ToLower：一次遍历，空串零分配。
func Fold(p string) string {
	if p == "" {
		return ""
	}
	// 快路径：没有反斜杠也没有大写字母时原样返回（多数调用点都是这种）。
	dirty := false
	for _, r := range p {
		if r == '\\' || unicode.IsUpper(r) {
			dirty = true
			break
		}
	}
	if !dirty {
		return p
	}
	// 折叠本身用 strings.ToLower：它与 unicode.ToLower 在少数 rune 上不同
	// （例如 'İ' → "i̇" 两码位），cognition 的旧实现就是 ToLower，这里保持逐字节等价。
	return strings.ToLower(strings.ReplaceAll(p, `\`, "/"))
}
