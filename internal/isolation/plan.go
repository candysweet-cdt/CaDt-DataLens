package isolation

import (
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type File struct {
	Path    string `json:"relPath"`
	Kind    string `json:"kind"`
	Status  string `json:"status"`
	Reason  string `json:"reason,omitempty"`
	Detail  string `json:"detail,omitempty"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
}
type Preview struct {
	Provider string `json:"provider"`
	PlanID   string `json:"planId"`
	Summary  string `json:"summary"`
	Root     string `json:"root"`
	Files    []File `json:"files"`
	Added    int    `json:"added"`
	Removed  int    `json:"removed"`
}
type Result struct {
	Mode    string `json:"mode"`
	Files   []File `json:"files"`
	Applied int    `json:"applied"`
	Skipped int    `json:"skipped"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
}
type candidate struct {
	file                    File
	before, draft, after    version
	current, edited, merged []byte
}

func (t *tree) baseline(path string) version {
	if v, ok := t.state.Applied[path]; ok {
		return v
	}
	return t.state.Base[path]
}
func (t *tree) evaluate(path string) (candidate, error) {
	if t.rules == nil {
		rules, e := projectRules(t.container)
		if e != nil {
			return candidate{}, e
		}
		t.rules = rules
	}
	if t.rules.denied(t.state.Root, path, "read") {
		return candidate{}, errors.New("项目规则禁止读取该路径")
	}
	base := t.baseline(path)
	s, v, e := read(t.workspace, path)
	if e != nil {
		return candidate{}, e
	}
	h, hv, e := read(t.main, path)
	if e != nil {
		return candidate{}, e
	}
	a := candidate{before: hv, draft: v, current: h, edited: s, file: File{Path: path, Status: "ok", Kind: "modify"}}
	f := &a.file
	if base.Hash == "" {
		f.Kind = "add"
	} else if v.Hash == "" {
		f.Kind = "delete"
	}
	switch {
	case base.Hash == v.Hash || hv.Hash == v.Hash:
		f.Status = "skipped"
		f.Reason = "改动已包含，无需再写"
	case t.rules.blocked(t.state.Root, path, f.Kind):
		f.Status = "blocked"
		f.Reason = "项目权限禁止回灌此路径"
	case hv.Hash != "" && !canRetireOriginal:
		f.Status = "blocked"
		f.Reason = "该平台尚未支持保护已有文件的并发写入，只能回灌新增文件"
	case hv.Hash != "" && hv.Mode&0222 == 0:
		f.Status = "blocked"
		f.Reason = "目标只读"
	case hv.Hash == base.Hash:
		a.merged = s
	case base.Hash == "" || v.Hash == "" || hv.Hash == "":
		f.Status = "conflict"
		f.Reason = "双方新增内容不同或删除与编辑重叠"
	default:
		original, e := blob(t.data, base)
		if e != nil {
			return candidate{}, e
		}
		a.merged, e = mergeText(original, h, s)
		if e != nil {
			f.Status = "conflict"
			f.Reason = e.Error()
		} else if digest(a.merged) == hv.Hash {
			f.Status = "skipped"
			f.Reason = "主目录已包含这次改动"
		}
	}
	if f.Status == "ok" {
		if v.Hash != "" {
			mode := hv.Mode
			if hv.Hash == "" {
				mode = v.Mode & 0777
			}
			a.after = version{digest(a.merged), mode}
		}
		f.Detail, f.Added, f.Removed = describe(h, a.merged)
		if f.Detail == "" {
			f.Detail = fmt.Sprintf("空文件：%s", f.Kind)
		}
	}
	return a, nil
}

func (t *tree) paths() (map[string]version, error) {
	rules, e := projectRules(t.container)
	if e != nil {
		return nil, e
	}
	t.rules = rules
	draft, _, e := scan(t.workspace, nil, nil, nil)
	if e != nil {
		return nil, e
	}
	base := maps.Clone(t.state.Base)
	maps.Copy(base, t.state.Applied)
	spellings := map[string]string{}
	for p := range base {
		if !validRel(p) {
			return nil, errors.New("登记包含无效文件路径")
		}
		spellings[strings.ToLower(p)] = p
	}
	changes := map[string]version{}
	for path, v := range draft {
		if old, ok := spellings[strings.ToLower(path)]; ok && old != path {
			return nil, fmt.Errorf("不能自动应用仅大小写重命名：%s / %s", old, path)
		}
		if v.Hash != base[path].Hash {
			changes[path] = v
		}
	}
	for path, v := range base {
		if v.Hash != "" && draft[path].Hash == "" {
			changes[path] = version{}
		}
	}
	if len(changes) > maxChanges {
		return nil, errors.New("改动超过 500 个文件，请分小批次处理")
	}
	return changes, nil
}
func (t *tree) stamp(p string, v version) string {
	b := t.baseline(p)
	return digest([]byte(fmt.Sprintf("%s\x00%s\x00%s\x00%d", p, b.Hash, v.Hash, v.Mode)))
}

func (m *Manager) Preview(dir, id string) (Preview, error) {
	return m.inspect(dir, id, true)
}

// Status never registers an approval or performs pending write recovery.
func (m *Manager) Status(dir, id string) (Preview, error) {
	return m.inspect(dir, id, false)
}

func (m *Manager) inspect(dir, id string, preview bool) (Preview, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, e := m.openTree(dir, id, preview)
	if e != nil {
		return Preview{}, e
	}
	defer t.close()
	if t.state.Pending != nil && !preview {
		return Preview{}, errors.New("上次回灌中断，请先重新预览以恢复")
	}
	if preview {
		if e = t.recoverPending(); e != nil {
			return Preview{}, e
		}
	}
	diff, e := t.paths()
	if e != nil {
		return Preview{}, e
	}
	out := Preview{Provider: "snapshot", Root: t.state.Root, Files: []File{}, Summary: "目录快照回灌：" + id}
	plan := approval{ID: id, Root: t.state.Root, Until: time.Now().Add(30 * time.Minute), Files: map[string]string{}}
	size := 0
	var removed, added bool
	for _, p := range slices.Sorted(maps.Keys(diff)) {
		item, e := t.evaluate(p)
		if e != nil {
			return Preview{}, e
		}
		if item.draft != diff[p] {
			return Preview{}, errors.New("副本在预览期间已变化，请重新预览")
		}
		f := item.file
		if f.Kind == "delete" {
			removed = true
		}
		if f.Kind == "add" {
			added = true
		}
		if !preview {
			f.Detail = ""
		}
		if preview && f.Status == "ok" {
			plan.Files[p] = t.stamp(p, item.draft)
		}
		size += len(f.Detail)
		if size > 256<<10 {
			return Preview{}, errors.New("审阅差异超过 256 KiB，请拆成小批次")
		}
		out.Added += f.Added
		out.Removed += f.Removed
		out.Files = append(out.Files, f)
	}
	// No rename inference in v1: a simultaneous add/delete could be a move.
	// Never materialize only half of an ambiguous pair.
	if removed && added {
		for i, f := range out.Files {
			if (f.Kind == "add" || f.Kind == "delete") && f.Status == "ok" {
				delete(plan.Files, f.Path)
				f.Status = "blocked"
				f.Reason = "同时有新增和删除，可能是重命名；请单独处理"
				out.Files[i] = f
				out.Added -= f.Added
				out.Removed -= f.Removed
			}
		}
	}
	if !preview {
		return out, nil
	}
	for key, p := range m.plans {
		if time.Now().After(p.Until) {
			delete(m.plans, key)
		}
	}
	if len(plan.Files) > 0 {
		if len(m.plans) >= 256 {
			return Preview{}, errors.New("审批计划过多，请稍后重试")
		}
		out.PlanID = nonce()
		m.plans[out.PlanID] = plan
	}
	return out, nil
}

func (m *Manager) Detail(dir, id, path string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, e := m.load(dir, id)
	if e != nil {
		return "", e
	}
	defer t.close()
	if !validRel(path) {
		return "", errors.New("路径不在可审查范围")
	}
	c, e := t.evaluate(path)
	if e != nil {
		return "", e
	}
	if c.file.Status != "conflict" {
		return "", errors.New("此路径没有未解决的三方冲突")
	}
	b, e := blob(t.data, t.baseline(path))
	if e != nil {
		return "", e
	}
	s, _, _ := describe(b, c.current)
	if len(s) > 32768 {
		return "", errors.New("冲突详情过长，请在本地查看原文件")
	}
	lines := strings.Split(s, "\n")
	if len(lines) > 200 {
		return strings.Join(lines[:200], "\n") + "\n…已截断", nil
	}
	return s, nil
}

// Apply consumes a single-use approval over the selected draft edits only.
// The current main file is read again; clean independent changes do not
// invalidate a decision, while modified drafts never inherit that decision.
func (m *Manager) Apply(dir, id, planID string, selected []string) (Result, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	result := Result{Mode: "partial", Files: []File{}}
	p, ok := m.plans[planID]
	if !ok || p.ID != id || p.Root != filepath.Clean(dir) || len(selected) == 0 || len(selected) > maxChanges || time.Now().After(p.Until) {
		return result, errors.New("无效或过期的回灌计划，请重新预览")
	}
	delete(m.plans, planID)
	t, e := m.openTree(dir, id, true)
	if e != nil {
		return result, e
	}
	defer t.close()
	if e = t.recoverPending(); e != nil {
		return result, e
	}
	diff, e := t.paths()
	if e != nil {
		return result, e
	}
	var added, removed bool
	for path, v := range diff {
		added = added || t.baseline(path).Hash == ""
		removed = removed || v.Hash == ""
	}
	seen := map[string]bool{}
	for _, path := range selected {
		if !validRel(path) || seen[path] || p.Files[path] == "" {
			return result, errors.New("选择超出审批范围")
		}
		v, ok := diff[path]
		if added && removed && (v.Hash == "" || t.baseline(path).Hash == "") {
			return result, errors.New("出现新增和删除组合，请重新预览")
		}
		if !ok || p.Files[path] != t.stamp(path, v) {
			return result, errors.New("待回灌内容有变，请重新预览")
		}
		seen[path] = true
	}
	var stop bool
	for _, path := range selected {
		f := File{Path: path, Status: "notapplied", Reason: "此前写入需恢复"}
		if !stop {
			c, err := t.evaluate(path)
			if err == nil && p.Files[path] != t.stamp(path, c.draft) {
				err = errors.New("副本内容变化，未应用")
			}
			if err == nil {
				f = c.file
				if f.Status == "ok" {
					err = t.commit(c, planID)
					if err == nil {
						f.Status = "applied"
					} else {
						// An uncommitted preflight failure (e.g. file in use) need not
						// block unrelated selections. Never replace an open journal.
						stop = t.state.Pending != nil
					}
				}
			}
			if err != nil {
				f.Status = "failed"
				f.Reason = err.Error()
			}
		}
		f.Detail = ""
		if f.Status == "applied" {
			result.Applied++
			result.Added += f.Added
			result.Removed += f.Removed
		} else {
			result.Skipped++
		}
		result.Files = append(result.Files, f)
	}
	return result, nil
}
