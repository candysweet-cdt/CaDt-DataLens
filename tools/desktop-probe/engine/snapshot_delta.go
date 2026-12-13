//go:build windows

package engine

// snapshot_delta.go：只保留上一份完整文本树，动作后仍可用于观察差异。
// 使用前后缀定位连续替换区间，保留重复行和控件顺序，不能用于重放操作。

import (
	"fmt"
	"strings"
	"time"
)

type deltaBase struct {
	id     int
	window windowInfo
	at     time.Time
	rows   []string
}

func snapshotRows(text string) []string {
	_, body, _ := strings.Cut(text, "\n")
	body = strings.TrimSuffix(body, "</window>")
	if body == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(body, "\n"), "\n")
}

func rowDelta(before, after []string, id int) string {
	first := 0
	for first < len(before) && first < len(after) && before[first] == after[first] {
		first++
	}
	a, b := len(before), len(after)
	for a > first && b > first && before[a-1] == after[b-1] {
		a--
		b--
	}
	if a == first && b == first {
		return fmt.Sprintf("since=%d unchanged", id)
	}
	var changes strings.Builder
	fmt.Fprintf(&changes, "since=%d row=%d (1-based) removed=%d added=%d", id, first+1, a-first, b-first)
	for _, line := range before[first:a] {
		changes.WriteString("\n- " + line)
	}
	for _, line := range after[first:b] {
		changes.WriteString("\n+ " + line)
	}
	return changes.String()
}

func (b *deltaBase) update(w windowInfo, id, since int, full string, now time.Time) string {
	rows := snapshotRows(full)
	result := full
	if since > 0 && since == b.id && w == b.window && now.Sub(b.at) <= 30*time.Second {
		if diff := rowDelta(b.rows, rows, since); len(diff) < len(full) {
			result = diff
		}
	}
	*b = deltaBase{id: id, window: w, at: now, rows: rows}
	return result
}
