// Package isolation implements the directory-snapshot provider. No repository,
// index, subprocess or executable is required. All merge inputs are immutable.
package isolation

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"
)

const (
	maxTextBytes = 2 << 20
	maxLines     = 60000
	maxCells     = 2_000_000 // sum of comparison budgets over anchor gaps, not per gap
)

var errAmbiguous = errors.New("重复行无法唯一定位，保留两边版本")
var errBudget = errors.New("差异超过自动合并预算")

type edit struct {
	lo, hi int
	text   []string
}
type pair struct{ b, t int }

func textLines(b []byte) ([]string, error) {
	if len(b) > maxTextBytes || bytes.Count(b, []byte{'\n'}) >= maxLines {
		return nil, errBudget
	}
	if !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
		return nil, errors.New("非 UTF-8 文本或二进制内容")
	}
	if len(b) == 0 {
		return nil, nil
	}
	lines := strings.SplitAfter(string(b), "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines, nil
}

// Unique common lines, kept in document order on both sides. Unlike a rename
// detector we never infer that moved code and edited code have the same identity.
func anchors(b, t []string) []pair {
	index := make(map[string]int, len(t))
	for i, v := range t {
		if _, ok := index[v]; ok {
			index[v] = -1
		} else {
			index[v] = i
		}
	}
	seen := make(map[string]int, len(b))
	for _, v := range b {
		seen[v]++
	}
	var ret []pair
	for i, v := range b {
		if j, ok := index[v]; ok && j >= 0 && seen[v] == 1 {
			if len(ret) > 0 && j < ret[len(ret)-1].t {
				return nil
			}
			ret = append(ret, pair{i, j})
		}
	}
	return ret
}

// A gap uses bounded LCS. If several optimal coordinates would attach the
// same repeated line to distinct baseline lines, do not choose arbitrarily.
func gap(b, t []string, off int, budget *int) ([]edit, error) {
	if slices.Equal(b, t) {
		return nil, nil
	}
	if len(b) == 0 || len(t) == 0 {
		return []edit{{off, off + len(b), t}}, nil
	}
	n, m := len(b), len(t)
	if n+1 > *budget/(m+1) {
		return nil, errBudget
	}
	cells := (n + 1) * (m + 1)
	*budget -= cells
	dp := make([]uint16, cells)
	at := func(i, j int) int { return i*(m+1) + j }
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			if b[i] == t[j] {
				dp[at(i, j)] = dp[at(i+1, j+1)] + 1
			} else {
				dp[at(i, j)] = max(dp[at(i+1, j)], dp[at(i, j+1)])
			}
		}
	}
	var out []edit
	bi, ti := 0, 0
	// Every possible first matched pair on an optimal path has the same
	// remaining length; require exactly one, restarting after that match.
	for bi < n && ti < m && dp[at(bi, ti)] > 0 {
		i, j := -1, -1
		k := dp[at(bi, ti)]
		for x := bi; x < n && dp[at(x, ti)] == k; x++ {
			for y := ti; y < m && dp[at(x, y)] == k; y++ {
				if b[x] == t[y] {
					if i >= 0 {
						return nil, errAmbiguous
					}
					i, j = x, y
				}
			}
		}
		if i < 0 {
			return nil, errAmbiguous
		}
		if i != bi || j != ti {
			out = append(out, edit{off + bi, off + i, t[ti:j]})
		}
		bi, ti = i+1, j+1
	}
	if bi < n || ti < m {
		out = append(out, edit{off + bi, off + n, t[ti:]})
	}
	return out, nil
}

func changes(b, t []string) ([]edit, error) {
	if slices.Equal(b, t) {
		return nil, nil
	}
	bs, ts, budget := 0, 0, maxCells
	var out []edit
	for _, a := range append(anchors(b, t), pair{len(b), len(t)}) {
		e, err := gap(b[bs:a.b], t[ts:a.t], bs, &budget)
		if err != nil {
			return nil, err
		}
		out = append(out, e...)
		bs, ts = a.b+1, a.t+1
	}
	return out, nil
}

func mergeText(base, head, draft []byte) ([]byte, error) {
	if bytes.Equal(head, base) || bytes.Equal(draft, head) {
		return draft, nil
	}
	if bytes.Equal(draft, base) {
		return head, nil
	}
	b, e := textLines(base)
	if e != nil {
		return nil, e
	}
	h, e := textLines(head)
	if e != nil {
		return nil, e
	}
	t, e := textLines(draft)
	if e != nil {
		return nil, e
	}
	left, e := changes(b, h)
	if e != nil {
		return nil, e
	}
	right, e := changes(b, t)
	if e != nil {
		return nil, e
	}
	all := append(left, right...)
	sort.SliceStable(all, func(i, j int) bool { return all[i].lo < all[j].lo })
	var buf strings.Builder
	cursor := 0
	var prev *edit
	for _, c := range all {
		if prev != nil {
			if c.lo == prev.lo && c.hi == prev.hi && slices.Equal(c.text, prev.text) {
				continue
			}
			// Touching changes need additional context to prove independence.
			// In particular insertion at a replace/delete boundary is not ordered.
			if c.lo <= prev.hi {
				return nil, fmt.Errorf("同一或相邻区间有不同修改（基线第 %d 行附近）", c.lo+1)
			}
		}
		for _, s := range b[cursor:c.lo] {
			buf.WriteString(s)
		}
		for _, s := range c.text {
			buf.WriteString(s)
		}
		cursor = c.hi
		prev = &c
	}
	for _, s := range b[cursor:] {
		buf.WriteString(s)
	}
	return []byte(buf.String()), nil
}

func describe(before, after []byte) (string, int, int) {
	a, e1 := textLines(before)
	b, e2 := textLines(after)
	if e1 == nil && e2 == nil {
		if edits, err := changes(a, b); err == nil {
			var out strings.Builder
			add, del := 0, 0
			for _, c := range edits {
				fmt.Fprintf(&out, "@@ 起点 %d，移除 %d，新增 %d @@\n", c.lo+1, c.hi-c.lo, len(c.text))
				for _, s := range a[c.lo:c.hi] {
					line(&out, '-', s)
					del++
				}
				for _, s := range c.text {
					line(&out, '+', s)
					add++
				}
			}
			return out.String(), add, del
		}
	}
	return fmt.Sprintf("完整内容替换（字节）：%d → %d\nSHA-256: %s → %s", len(before), len(after), digest(before), digest(after)), 0, 0
}

func line(out *strings.Builder, prefix byte, s string) {
	out.WriteByte(prefix)
	out.WriteString(s)
	if !strings.HasSuffix(s, "\n") {
		out.WriteString("\n\\ 无末尾换行\n")
	}
}
