// Package structuredir：目录结构树生成（├──/└── 文本），纯文件系统遍历。
package structuredir

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"datalens/internal/search"
)

type structureNode struct {
	name     string
	isDir    bool
	children []*structureNode
}

func isASCIIDigit(c byte) bool {
	return c >= '0' && c <= '9'
}

// naturalLess 模拟 Windows 资源管理器的自然排序：忽略大小写，数字按数值比较
func naturalLess(a, b string) bool {
	la := strings.ToLower(a)
	lb := strings.ToLower(b)
	i, j := 0, 0
	for i < len(la) && j < len(lb) {
		if isASCIIDigit(la[i]) && isASCIIDigit(lb[j]) {
			si, sj := i, j
			for i < len(la) && isASCIIDigit(la[i]) {
				i++
			}
			for j < len(lb) && isASCIIDigit(lb[j]) {
				j++
			}
			na := strings.TrimLeft(la[si:i], "0")
			nb := strings.TrimLeft(lb[sj:j], "0")
			if na == "" {
				na = "0"
			}
			if nb == "" {
				nb = "0"
			}
			if len(na) != len(nb) {
				return len(na) < len(nb)
			}
			if na != nb {
				return na < nb
			}
			continue
		}
		if la[i] != lb[j] {
			return la[i] < lb[j]
		}
		i++
		j++
	}
	if i == len(la) && j == len(lb) {
		// 数字相等但前导零数量不同时，短名（a1）排在长名（a01）前；
		// 其余情况用原字符串兜底，保证比较关系反对称且稳定
		if len(la) != len(lb) {
			return len(la) < len(lb)
		}
		if la == lb {
			return a < b
		}
		return la < lb
	}
	return i == len(la)
}

func sortStructureChildren(children []*structureNode) {
	sort.SliceStable(children, func(i, j int) bool {
		a, b := children[i], children[j]
		if a.isDir != b.isDir {
			return a.isDir
		}
		return naturalLess(a.name, b.name)
	})
}

// structureChildren 读取目录并递归；root 级错误返回给调用方，子级读取失败时跳过。
// rel 为当前目录相对导出根的路径（正斜杠，根为空串）：search.SkipPath 命中的目录整棵跳过
//（AI 隔离 worktree .cadt/worktree 不进导出树，`.cadt/worktree` 目录名本身也不出现；
// 从 worktree 自身发起的导出 rel 不命中，照常渲染）。
// ignore 为默认软忽略 + 用户 search-ignore（! 可覆盖默认），与搜索四处同口径。
func structureChildren(dir string, rel string, ignore *search.IgnoreRules) ([]*structureNode, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	children := make([]*structureNode, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		childRel := joinRel(rel, name)
		isDir := entry.IsDir() && entry.Type()&os.ModeSymlink == 0
		if isDir {
			if search.SkipPath(childRel) {
				continue
			}
			if ignore.ShouldSkipDir(name, childRel) {
				continue
			}
		} else if ignore.ShouldSkipFile(name, childRel) {
			continue
		}
		node := &structureNode{name: name, isDir: isDir}
		if isDir {
			node.children, _ = structureChildren(filepath.Join(dir, name), childRel, ignore)
		}
		children = append(children, node)
	}
	sortStructureChildren(children)
	return children, nil
}

// joinRel 拼接相对路径（正斜杠）；根为空串时返回 name 自身。
func joinRel(rel, name string) string {
	if rel == "" {
		return name
	}
	return rel + "/" + name
}

func writeStructureTree(b *strings.Builder, children []*structureNode, prefix string) {
	for i, child := range children {
		last := i == len(children)-1
		if last {
			b.WriteString(prefix)
			b.WriteString("└── ")
		} else {
			b.WriteString(prefix)
			b.WriteString("├── ")
		}
		b.WriteString(child.name)
		b.WriteByte('\n')
		if child.isDir && len(child.children) > 0 {
			nextPrefix := prefix
			if last {
				nextPrefix += "    "
			} else {
				nextPrefix += "│   "
			}
			writeStructureTree(b, child.children, nextPrefix)
		}
	}
}

// ResolveRoot 解析导出根目录：返回清理后的绝对路径与根名。
func ResolveRoot(dir string) (string, string, error) {
	if strings.TrimSpace(dir) == "" {
		return "", "", fmt.Errorf("没有目录")
	}
	info, err := os.Stat(dir)
	if err != nil {
		return "", "", err
	}
	if !info.IsDir() {
		return "", "", fmt.Errorf("不是目录：%s", dir)
	}
	clean := filepath.Clean(dir)
	rootName := filepath.Base(clean)
	if rootName == "" || rootName == "." || rootName == string(filepath.Separator) {
		rootName = clean
	}
	return clean, rootName, nil
}

// Render 生成目录结构文本（目录名在首行，子项用 ├──/└── 连接）。
func Render(dir string) (string, error) {
	return RenderWithContainer(dir, "")
}

// RenderWithContainer uses the host-resolved workspace data container for the
// user search-ignore table while scanning the project directory tree.
func RenderWithContainer(dir, container string) (string, error) {
	clean, rootName, err := ResolveRoot(dir)
	if err != nil {
		return "", err
	}
	children, err := structureChildren(clean, "", search.LoadIgnoreRulesWithContainer(clean, container))
	if err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString(rootName)
	b.WriteByte('\n')
	writeStructureTree(&b, children, "")
	return b.String(), nil
}
