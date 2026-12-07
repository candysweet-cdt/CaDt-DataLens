package gitinfo

import (
	"os"
	"path/filepath"
	"strings"
)

// reporoot.go：**不跑 git 进程**的仓库根探测（只找 `.git` 标记，目录或文件都算）。
//
// 为什么不用 `git rev-parse --show-toplevel`：AI 每轮组装系统提示词都要问一次，为一个
// 文件系统事实去拉起进程不划算；而且 worktree / submodule 的 `.git` 是**文件**不是目录，
// 按目录判会漏。这里只做「哪一层开始是仓库」这一件事，git 是否可用另有 `GitStatusFor`。

// gitMarkerName 仓库根标记名（`.git` 目录 = 普通仓库，`.git` 文件 = worktree / submodule）。
const gitMarkerName = ".git"

// GitRepoRootFor 返回 dir 所在仓库的根；dir 本身不是仓库时逐级向上找。
// 找不到（非仓库、路径不存在、越过文件系统根）返回空串而不是错误——
// 「不在仓库里」是正常状态，不该让调用方处理一个 error 分支。
func (s *Service) GitRepoRootFor(dir string) (string, error) {
	return GitRepoRoot(dir), nil
}

// GitRepoRoot 包级入口（前端绑定与内部调用共用一份口径）。
func GitRepoRoot(dir string) string {
	start := strings.TrimSpace(dir)
	if start == "" {
		return ""
	}
	abs, err := filepath.Abs(start)
	if err != nil {
		return ""
	}
	cur := abs
	for {
		if hasMarker(cur) {
			return cur
		}
		parent := filepath.Dir(cur)
		// filepath.Dir 到根后自指（"/" → "/"、"C:\\" → "C:\\"），以此终止上溯。
		if parent == cur {
			return ""
		}
		cur = parent
	}
}

func hasMarker(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, gitMarkerName))
	return err == nil
}
