//go:build windows

package engine

// snapshot_index.go：显式查询最近一次完整观察，避免为同一帧重复跨进程建树。
// 不缓存 UIA 指针，不用于动作、等待或默认的实时 Find。

import (
	"fmt"
	"strings"
	"time"
	"unicode"
)

type snapshotIndex struct {
	seq     int
	window  windowInfo
	at      time.Time
	entries []Node
	names   map[string][]int
}

// 与实时 Find 的 EqualFold 共用 Unicode 简单折叠类（例如 S 和 ſ）。
func nameKey(s string) string {
	return strings.Map(func(r rune) rune {
		// SimpleFold 按码点递增循环，选最大码点便于对所有成员归一。
		for next := unicode.SimpleFold(r); next > r; next = unicode.SimpleFold(r) {
			r = next
		}
		return r
	}, s)
}

func (idx *snapshotIndex) clear() {
	*idx = snapshotIndex{seq: idx.seq}
}

func (idx *snapshotIndex) store(win windowInfo, nodes []Node, now time.Time) int {
	idx.clear()
	idx.seq++
	idx.window = win
	idx.at = now
	idx.names = map[string][]int{}
	for _, n := range nodes {
		if !interactiveNode(n) {
			continue
		}
		key := nameKey(n.Name)
		idx.names[key] = append(idx.names[key], len(idx.entries))
		idx.entries = append(idx.entries, n)
	}
	return idx.seq
}

func (idx *snapshotIndex) search(win windowInfo, id int, f findOpts, now time.Time) ([]Node, error) {
	if idx.names == nil || id != idx.seq || win != idx.window || now.Sub(idx.at) > 30*time.Second {
		return nil, fmt.Errorf("指定的 snapshot_id 已失效，请重新 Snapshot 或省略 snapshot_id 实时查询")
	}
	if err := f.compile(); err != nil {
		return nil, err
	}
	var result []Node
	if f.Exact && !f.Regex {
		for _, i := range idx.names[nameKey(f.Name)] {
			n := idx.entries[i]
			if f.match(n) {
				result = append(result, n)
			}
			if len(result) >= f.Max {
				break
			}
		}
	} else {
		for _, n := range idx.entries {
			if f.match(n) {
				result = append(result, n)
			}
			if len(result) >= f.Max {
				break
			}
		}
	}
	return result, nil
}
