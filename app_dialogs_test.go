package main

import (
	"testing"
)

// dialogFilterOrAny 同时接受短 id 与 glob 模式（*.csv / *.sql / *.db ...）。
// 数据库导出/新建 SQLite 等调用点传的是 glob，回归前这些一律退化成「所有文件」。
func TestDialogFilterOrAny(t *testing.T) {
	cases := []struct {
		filter    string
		wantFirst string // 期望第一条过滤器的 Pattern
	}{
		{"txt", "*.txt"},
		{"TXT", "*.txt"}, // 大小写不敏感
		{"*.csv", "*.csv"},
		{"*.jsonl", "*.jsonl"},
		{"*.sql", "*.sql"},
		{"*.db", "*.db"},
		{"*.json", "*.json"},
		{"*.xyz", "*.xyz"}, // 未登记扩展名也按原样构造，不退化成 any
		{"", "*.*"},
		{"unknown", "*.*"},
	}
	for _, c := range cases {
		got := dialogFilterOrAny(c.filter)
		if len(got) == 0 {
			t.Errorf("dialogFilterOrAny(%q) 返回空", c.filter)
			continue
		}
		if got[0].Pattern != c.wantFirst {
			t.Errorf("dialogFilterOrAny(%q)[0].Pattern = %q, want %q", c.filter, got[0].Pattern, c.wantFirst)
		}
	}
}
