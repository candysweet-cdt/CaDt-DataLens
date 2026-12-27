package isolation

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"datalens/internal/sessionlock"
)

type tree struct {
	main, workspace, data *os.Root
	// container 是工作区数据容器（.cadt 之上的那一层）：隔离区、归档与工作区
	// 权限规则都从它长出来。项目内模式它就是 main（同一棵树），外置模式是
	// <应用数据>/workspaces/<id>。
	container     *os.Root
	containerPath string
	state         manifest
	rules         scopeRules
	lease         *sessionlock.FileLock
	io            journalIO
}

func (t *tree) close() {
	defer t.lease.Release()
	t.lease = nil
	for _, r := range []*os.Root{t.main, t.workspace, t.data} {
		if r != nil {
			r.Close()
		}
	}
	if t.container != nil && t.container != t.main {
		t.container.Close()
	}
}
func (t *tree) info() Info {
	v := t.state
	return Info{"snapshot", v.ID, filepath.Join(t.containerPath, filepath.FromSlash(folder), v.ID), v.ID, v.Skipped, len(v.Base)}
}
func openSub(r *os.Root, rel string, create bool) (*os.Root, error) {
	path := ""
	for _, item := range strings.Split(rel, "/") {
		if item == "" || item == "." || item == ".." {
			return nil, errors.New("无效的隔离目录")
		}
		path = filepath.Join(path, item)
		fi, e := r.Lstat(path)
		if errors.Is(e, fs.ErrNotExist) && create {
			if e = r.Mkdir(path, 0700); e != nil && !errors.Is(e, fs.ErrExist) {
				return nil, e
			}
			fi, e = r.Lstat(path)
		}
		if e != nil {
			return nil, e
		}
		if unsafeEntry(fi) || !fi.IsDir() {
			return nil, fmt.Errorf("隔离区目录类型异常：%s", path)
		}
	}
	return r.OpenRoot(path)
}
func (m *Manager) Create(dir, owner string) (Info, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	dir = filepath.Clean(dir)
	if strings.TrimSpace(owner) == "" {
		return Info{}, errors.New("缺少会话标识")
	}
	root, storeRoot, e := m.roots(dir, true)
	if e != nil {
		return Info{}, e
	}
	defer root.Close()
	defer storeRoot.Close()
	// A 类：隔离区与归档落工作区数据容器（项目内模式就是项目根本身）。
	container, e := m.containerFor(dir)
	if e != nil {
		return Info{}, e
	}
	containerRoot, containerPath, e := m.openContainer(container, dir, root, true)
	if e != nil {
		return Info{}, e
	}
	if containerRoot != root {
		defer containerRoot.Close()
	}
	ri, e := identity(root)
	if e != nil {
		return Info{}, e
	}
	// Validate limits and unsupported files before creating any writable
	// stage or private blobs. The second pass verifies this initial view.
	rules, e := projectRules(containerRoot)
	if e != nil {
		return Info{}, e
	}
	initial, _, e := scan(root, nil, rules, m.deps.IgnoredFiles)
	if e != nil {
		return Info{}, fmt.Errorf("未启动隔离任务：%w", e)
	}
	id := "snap-" + nonce()
	if e = storeRoot.Mkdir(id, 0700); e != nil {
		return Info{}, e
	}
	data, e := openSub(storeRoot, id, false)
	if e != nil {
		return Info{}, e
	}
	defer data.Close()
	if e = data.Mkdir("blobs", 0700); e != nil {
		return Info{}, e
	}
	parent, e := openSub(containerRoot, folder, true)
	if e != nil {
		return Info{}, e
	}
	defer parent.Close()
	// Only a fully copied and verified directory becomes visible at its final name.
	temp := "building-" + nonce()
	if e = parent.Mkdir(temp, 0700); e != nil {
		return Info{}, e
	}
	draft, e := openSub(parent, temp, false)
	if e != nil {
		return Info{}, e
	}
	defer draft.Close()
	di, e := identity(draft)
	if e != nil {
		return Info{}, e
	}
	base, excluded, e := scan(root, func(rel string, b []byte, v version) error {
		if e := store(data, b, v); e != nil {
			return e
		}
		if e := guard(draft, rel, true); e != nil {
			return e
		}
		if e := exclusive(draft, rel, b, v.Mode|0600); e != nil {
			return e
		}
		_, copy, e := read(draft, rel)
		if e != nil {
			return e
		}
		if copy.Hash != v.Hash {
			return fmt.Errorf("副本校验失败：%s", rel)
		}
		return nil
	}, rules, m.deps.IgnoredFiles)
	if e != nil {
		return Info{}, fmt.Errorf("未启动隔离任务：%w", e)
	}
	if !maps.Equal(base, initial) {
		return Info{}, errors.New("未启动隔离任务：[SNAPSHOT_CHANGED] 源目录在创建期间发生变化，请重试")
	}
	s := manifest{Schema: 1, ID: id, Root: dir, RootIdentity: ri, DraftIdentity: di, Owner: owner, Base: base, Applied: map[string]version{}, Skipped: excluded}
	if e = save(data, &s); e != nil {
		return Info{}, e
	}
	if e = draft.Close(); e != nil {
		return Info{}, e
	}
	if e = parent.Rename(temp, id); e != nil {
		return Info{}, e
	}
	return (&tree{state: s, container: containerRoot, containerPath: containerPath}).info(), nil
}
func (m *Manager) load(dir, id string) (*tree, error) {
	return m.openTree(dir, id, false)
}

// Preview may reconcile an interrupted publish; serialize all mutation
// and recovery for one workspace *before* reading any snapshot's journal.
// Status/List/Detail remain read-only and never create a lock.
func (m *Manager) openTree(dir, id string, mutating bool) (*tree, error) {
	if !IsSnapshot(id) {
		return nil, errors.New("无效的目录快照标识")
	}
	dir = filepath.Clean(dir)
	root, meta, e := m.roots(dir, false)
	if e != nil {
		return nil, e
	}
	defer meta.Close()
	// A 类：隔离区在工作区数据容器下（项目内模式就是项目根本身）。
	container, e := m.containerFor(dir)
	if e != nil {
		return nil, e
	}
	containerRoot, containerPath, e := m.openContainer(container, dir, root, false)
	if e != nil {
		return nil, e
	}
	t := &tree{main: root, io: m.io, container: containerRoot, containerPath: containerPath}
	success := false
	defer func() {
		if !success {
			t.close()
		}
	}()
	if mutating {
		const lockName = "publish.lock"
		if e = guard(meta, lockName, false); e != nil {
			return nil, e
		}
		t.lease, e = sessionlock.TryLockFile(filepath.Join(meta.Name(), lockName))
		if e != nil {
			return nil, fmt.Errorf("隔离工作区正忙或无法锁定，未写入：%w", e)
		}
	}
	t.data, e = openSub(meta, id, false)
	if e != nil {
		return nil, e
	}
	raw, _, e := read(t.data, "manifest.json")
	if e != nil {
		return nil, e
	}
	s := &t.state
	if json.Unmarshal(raw, s) != nil || s.Schema != 1 || s.ID != id || s.Root != dir || s.Base == nil || s.Applied == nil {
		return nil, errors.New("隔离登记损坏或工作区不匹配")
	}
	t.workspace, e = openSub(containerRoot, folder+"/"+id, false)
	if e != nil {
		return nil, e
	}
	ri, e := identity(root)
	if e != nil {
		return nil, e
	}
	di, e := identity(t.workspace)
	if e != nil {
		return nil, e
	}
	if ri != s.RootIdentity || di != s.DraftIdentity {
		return nil, errors.New("目录已被替换，拒绝应用或清理")
	}
	success = true
	return t, nil
}
func (m *Manager) List(dir string) ([]Info, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	items := []Info{}
	main, e := checkedDir(dir, false)
	if e != nil {
		return nil, e
	}
	defer main.Close()
	container, e := m.containerFor(dir)
	if e != nil {
		return nil, e
	}
	containerRoot, _, e := m.openContainer(container, dir, main, false)
	if e != nil {
		return nil, e
	}
	if containerRoot != main {
		defer containerRoot.Close()
	}
	parent, e := openSub(containerRoot, folder, false)
	if errors.Is(e, fs.ErrNotExist) {
		return items, nil
	}
	if e != nil {
		return nil, e
	}
	defer parent.Close()
	entries, e := fs.ReadDir(parent.FS(), ".")
	if e != nil {
		return nil, e
	}
	for _, d := range entries {
		if !IsSnapshot(d.Name()) {
			continue
		}
		t, e := m.load(dir, d.Name())
		if e != nil {
			return nil, e
		}
		items = append(items, t.info())
		t.close()
	}
	return items, nil
}

// Archive removes the active registration without recursively deleting any
// working file. Dirty, excluded or concurrently added files all travel together.
func (m *Manager) Archive(dir, id string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, e := m.openTree(dir, id, true)
	if e != nil {
		return "", e
	}
	defer t.close()
	if e = t.recoverPending(); e != nil {
		return "", e
	}
	a, e := openSub(t.container, archives, true)
	if e != nil {
		return "", e
	}
	a.Close()
	name := archives + "/" + id + "-" + nonce()
	if _, e := t.container.Lstat(name); !errors.Is(e, fs.ErrNotExist) {
		return "", errors.New("归档路径已存在或无法确认")
	}
	if e = t.workspace.Close(); e != nil {
		return "", e
	}
	t.workspace = nil
	if e = t.container.Rename(folder+"/"+id, name); e != nil {
		return "", e
	}
	for key, p := range m.plans {
		if p.ID == id {
			delete(m.plans, key)
		}
	}
	return filepath.Join(t.containerPath, filepath.FromSlash(name)), nil
}
