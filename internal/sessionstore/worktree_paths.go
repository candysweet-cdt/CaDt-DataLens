package sessionstore

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// RegisteredWorktreePaths 是孤儿判定专用的只读快照。nil 表示登记不完整，
// 不能推断任何目录是孤儿；只有完整读完且没有登记才返回非 nil 空切片。
// 不复用 List：它会建根、跳过坏桶，并用不含 worktree 的正文 header 兜底。
func RegisteredWorktreePaths(s *Store) []string {
	if s == nil || s.Root == "" {
		return nil
	}
	entries, err := os.ReadDir(s.Root)
	if err != nil {
		return nil
	}
	paths := []string{}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() && name == sessionLockDirName {
			continue
		}
		if !entry.IsDir() {
			if !entry.Type().IsRegular() || (s.bucketed && isBucketDirName(name)) {
				return nil
			}
			continue
		}
		if !s.bucketed {
			if !appendWorktreePath(&paths, s.Root, name) {
				return nil
			}
			continue
		}
		if !isBucketDirName(name) {
			// 未识别的桶或旧版平铺会话：不可把未扫描的数据视为没有登记。
			return nil
		}
		dir := filepath.Join(s.Root, name)
		sessions, err := os.ReadDir(dir)
		if err != nil {
			return nil
		}
		for _, session := range sessions {
			if !session.IsDir() {
				if !session.Type().IsRegular() || session.Name() == aiSessionMetaName || session.Name() == aiSessionLogName {
					return nil
				}
				continue // ws.json 等桶信息不参与登记。
			}
			if !appendWorktreePath(&paths, dir, session.Name()) {
				return nil
			}
		}
	}
	return paths
}

func appendWorktreePath(paths *[]string, dir, id string) bool {
	if !ValidSessionID(id) {
		return false
	}
	path := filepath.Join(dir, id, aiSessionMetaName)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > aiSessionMetaLimit {
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > aiSessionMetaLimit {
		return false
	}
	var meta struct {
		ID       string `json:"id"`
		Worktree *struct {
			Path string `json:"path"`
		} `json:"worktree"`
	}
	if json.Unmarshal(raw, &meta) != nil || meta.ID != id {
		return false
	}
	if meta.Worktree != nil {
		p := meta.Worktree.Path
		if !filepath.IsAbs(p) || strings.TrimSpace(p) != p || filepath.Dir(filepath.Clean(p)) == filepath.Clean(p) {
			return false
		}
		*paths = append(*paths, p)
	}
	return true
}
