package steward

import (
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// A grant is never inferred from recents or the foreground window. Its opaque ID
// changes after revocation, even if the very same path is later registered again.
type grant struct {
	ID      string `json:"id"`
	Root    string `json:"root"`
	Scope   string `json:"scope"`
	Version string `json:"version"`
}

func current(root string) (string, error) {
	resolved, err := filepath.EvalSymlinks(root)
	if err != nil || !filepath.IsAbs(root) || filepath.Clean(resolved) != root {
		return "", errors.New("工作区不可用或路径已变化，请重新授权")
	}
	d, err := os.OpenRoot(root)
	if err != nil {
		return "", errors.New("工作区已离线")
	}
	defer d.Close()
	f, err := d.Open(".")
	if err != nil {
		return "", err
	}
	defer f.Close()
	id, err := directoryIdentity(f)
	if err != nil {
		return "", err
	}
	raw, err := readRules(d)
	if err != nil {
		return "", err
	}
	return digest(root, id, raw), nil
}
func inside(parent, path string) bool {
	rel, err := filepath.Rel(parent, path)
	return err == nil && filepath.IsLocal(rel)
}
func (s *Service) grant(n *ledger, root, scope string) error {
	if scope != "read" && scope != "edit" {
		return errors.New("仅可选择只读或逐项审批编辑")
	}
	if !filepath.IsAbs(root) || strings.HasPrefix(root, `\\`) {
		return errors.New("请选择本地项目目录")
	}
	path, err := filepath.EvalSymlinks(filepath.Clean(root))
	if err != nil || !strings.EqualFold(path, filepath.Clean(root)) || filepath.Dir(path) == path ||
		inside(s.deps.Root(), path) || inside(path, s.deps.Root()) {
		return errors.New("不能授权磁盘根、链接、DataLens 资料或其父目录")
	}
	for _, g := range n.Grants {
		if inside(g.Root, path) || inside(path, g.Root) {
			return errors.New("该目录与已有授权重复或嵌套，请先核对授权")
		}
	}
	version, err := current(path)
	if err != nil {
		return err
	}
	n.Grants = append(n.Grants, grant{rand.Text(), path, scope, version})
	return s.commit(n)
}
func (g grant) check() error {
	id, err := current(g.Root)
	if err != nil || g.Version != id {
		return errors.New("工作区离线、已替换或已移动，请重新授权")
	}
	return nil
}
func (st *ledger) targets(ids []string) ([]grant, error) {
	selected := []grant{}
	seen := map[string]bool{}
	for _, id := range ids {
		if id == "" || seen[id] {
			return nil, errors.New("目标为空或重复")
		}
		for _, g := range st.Grants {
			if g.ID == id {
				if err := g.check(); err != nil {
					return nil, err
				}
				seen[id] = true
				selected = append(selected, g)
				break
			}
		}
		if !seen[id] {
			return nil, errors.New("未登记或已撤销的目标")
		}
	}
	return selected, nil
}
