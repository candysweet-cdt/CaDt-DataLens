package gitinfo

// workspace_data.go：工作区私有数据（A 类）的落点解析。
//
// 分类口径：
//   - A 类（必须跟随工作区数据根）：回滚备份、AI 隔离 worktree、导出报告、补丁快照
//     ——都是工作区私有数据，外置模式下落 <应用数据>/workspaces/<id>/.cadt 之下，
//     主目录里不再产生 .cadt。
//   - B 类（必须留在主目录 / 项目根）：被操作的仓库本身、Git 工作树、源码——不动。
//   - D 类（仅字面量 / 排除规则）：快照排除的 ".cadt" 前缀、隔离分支前缀 "cadt/wt/"、
//     gitignore 里的 .cadt 规则——保持原样，它们是匹配规则不是落点。

import (
	"path/filepath"
	"strings"
)

// dataRootIn 解析工作区数据根（A 类落点）：容器非空 → <容器>/.cadt；否则 <root>/.cadt。
// 容器为空 = 项目内模式，路径与改造前逐字一致。
func dataRootIn(root, container string) string {
	if strings.TrimSpace(container) == "" {
		return filepath.Join(filepath.Clean(root), ".cadt")
	}
	return filepath.Join(filepath.Clean(container), ".cadt")
}

// worktreeRootIn 解析 AI 隔离区根目录（A 类：隔离区是工作区私有数据）。
func worktreeRootIn(root, container string) string {
	return filepath.Join(dataRootIn(root, container), "worktree")
}

// pathUnder 判断 p 是否在 base 之下（词法比较；Windows 下大小写不敏感）。
func pathUnder(base, p string) bool {
	base = strings.TrimSpace(base)
	if base == "" || strings.TrimSpace(p) == "" {
		return false
	}
	rel, err := filepath.Rel(filepath.Clean(base), filepath.Clean(p))
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// worktreeDisplayPath 报告里的隔离区路径：项目内模式是 ".cadt/worktree/<name>"；
// 外置模式隔离区已不在主目录下，给绝对路径。
func worktreeDisplayPath(root, container, name string) string {
	if strings.TrimSpace(container) == "" {
		return worktreeDirName + "/" + name
	}
	return filepath.ToSlash(filepath.Join(worktreeRootIn(root, container), name))
}
