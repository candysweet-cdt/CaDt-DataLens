package workspaceprofile

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"datalens/internal/atomfile"
)

const (
	profileFile     = "workspace-profiles.json"
	maxProfileBytes = 4 << 20
	maxRoots        = 32
	maxProfiles     = 512
)

var (
	ErrConflict    = errors.New("工作区配置已变化，请重新读取")
	ErrUnavailable = errors.New("工作区配置不可用，已保留原文件")
	ErrOverlap     = errors.New("源文件夹重复或交叠")
	ErrInvalid     = errors.New("工作区配置参数无效")
)

type Change struct {
	ID       string `json:"id"`
	Major    string `json:"major"`
	Revision int    `json:"revision"`
	Removed  bool   `json:"removed"`
}

// Store has no listeners, filesystem scans, or writes on the read path.
type Store struct {
	Root       string
	LockWriter func(filename string) (release func(), err error)
}

type catalog struct {
	Version    int       `json:"version"`
	Workspaces []Profile `json:"workspaces"`
}

type SaveRequest struct {
	ID               string   `json:"id"`
	ExpectedRevision int      `json:"expectedRevision"`
	Name             string   `json:"name"`
	Icon             string   `json:"icon"`
	Color            string   `json:"color"`
	MajorIndex       int      `json:"majorIndex"`
	Roots            []Member `json:"roots"`
}

func (s Store) path() (string, error) {
	if !filepath.IsAbs(s.Root) {
		return "", ErrUnavailable
	}
	return filepath.Join(s.Root, profileFile), nil
}

func (s Store) List() ([]Profile, error) {
	path, err := s.path()
	if err != nil {
		return nil, err
	}
	state, err := readCatalog(path)
	return state.Workspaces, err
}

func readCatalog(path string) (catalog, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return catalog{1, []Profile{}}, nil
	}
	if err != nil {
		return catalog{}, fmt.Errorf("%w：%v", ErrUnavailable, err)
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxProfileBytes+1))
	if err != nil || len(raw) > maxProfileBytes {
		return catalog{}, ErrUnavailable
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	var state catalog
	if err := d.Decode(&state); err != nil {
		return catalog{}, ErrUnavailable
	}
	var tail any
	if err := d.Decode(&tail); !errors.Is(err, io.EOF) {
		return catalog{}, ErrUnavailable
	}
	if !validCatalog(state) {
		return catalog{}, ErrUnavailable
	}
	return state, nil
}

func validCatalog(state catalog) bool {
	if state.Version != 1 || state.Workspaces == nil || len(state.Workspaces) > maxProfiles {
		return false
	}
	ids := make(map[string]bool)
	majors := make(map[string]bool)
	for _, p := range state.Workspaces {
		if p.ID == "" || ids[p.ID] || p.Revision < 1 || p.Revision >= 1<<31 || !validMetadata(p.Name, p.Icon, p.Color) || len(p.Roots) < 1 || len(p.Roots) > maxRoots {
			return false
		}
		ids[p.ID] = true
		logicalNames := make(map[string]bool)
		for _, a := range p.RetiredAliases {
			if !ValidAlias(a) || logicalNames[aliasKey(a)] {
				return false
			}
			logicalNames[aliasKey(a)] = true
		}
		for _, r := range p.Roots {
			if r.ID == "" || ids[r.ID] || !filepath.IsAbs(r.Path) || !ValidAlias(r.Alias) || r.Alias != aliasText(r.Alias) || logicalNames[aliasKey(r.Alias)] {
				return false
			}
			ids[r.ID] = true
			logicalNames[aliasKey(r.Alias)] = true
		}
		r, found := member(p, p.Major)
		key := localKey(r.Path)
		if !found || majors[key] {
			return false
		}
		majors[key] = true
	}
	return true
}

func validMetadata(name, icon, color string) bool {
	return strings.TrimSpace(name) != "" && len(name) <= 512 && strings.IndexFunc(name, unicode.IsControl) < 0 &&
		len(icon) <= 64 && len(color) <= 48 && strings.IndexFunc(icon+color, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_')
	}) < 0
}

func mint(prefix string) string {
	var data [16]byte
	_, _ = rand.Read(data[:]) // Go >=1.26: Read fills the buffer or terminates.
	return prefix + hex.EncodeToString(data[:])
}

func (s Store) update(fn func(*catalog) (bool, error)) error {
	path, err := s.path()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.Root, 0o700); err != nil {
		return err
	}
	if s.LockWriter == nil {
		return ErrUnavailable
	}
	release, err := s.LockWriter(path + ".lock")
	if err != nil {
		return err
	}
	defer release()
	state, err := readCatalog(path)
	if err != nil {
		return err
	}
	dirty, err := fn(&state)
	if err != nil || !dirty {
		return err
	}
	if !validCatalog(state) {
		return ErrInvalid
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	if len(data) >= maxProfileBytes {
		return ErrInvalid
	}
	return atomfile.WriteFileAtomicMode(path, append(data, '\n'), 0o600)
}

func (s Store) Save(req SaveRequest) (saved Profile, changed bool, err error) {
	req.Name = strings.TrimSpace(req.Name)
	if !validMetadata(req.Name, req.Icon, req.Color) || len(req.Roots) < 1 || len(req.Roots) > maxRoots ||
		req.MajorIndex < 0 || req.MajorIndex >= len(req.Roots) || (req.ID == "") != (req.ExpectedRevision == 0) {
		return Profile{}, false, ErrInvalid
	}
	err = s.update(func(state *catalog) (bool, error) {
		oldIdx := -1
		for idx, item := range state.Workspaces {
			existing, _ := member(item, item.Major)
			if req.ID == "" && localKey(existing.Path) == localKey(req.Roots[req.MajorIndex].Path) {
				saved = item
				return false, nil
			}
			if req.ID != "" && item.ID == req.ID {
				oldIdx = idx
				break
			}
		}
		var old Profile
		if oldIdx >= 0 {
			old = state.Workspaces[oldIdx]
			if old.Revision != req.ExpectedRevision {
				return false, ErrConflict
			}
		} else if req.ID != "" {
			return false, ErrConflict
		}
		profile, err := compose(old, req)
		if err != nil {
			return false, err
		}
		if oldIdx >= 0 {
			if profile.Name == old.Name && profile.Icon == old.Icon && profile.Color == old.Color && sameMembers(profile.Roots, old.Roots) {
				saved = old
				return false, nil
			}
			state.Workspaces[oldIdx] = profile
		} else {
			state.Workspaces = append(state.Workspaces, profile)
		}
		saved, changed = profile, true
		return true, nil
	})
	if err != nil {
		return Profile{}, false, err
	}
	return saved, changed, nil
}

func sameMembers(a, b []Member) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func compose(old Profile, req SaveRequest) (Profile, error) {
	p := Profile{ID: old.ID, Revision: old.Revision + 1, Name: req.Name, Icon: req.Icon, Color: req.Color,
		Major: old.Major, RetiredAliases: append([]string{}, old.RetiredAliases...), Roots: make([]Member, len(req.Roots))}
	if p.ID == "" {
		p.ID = mint("ws-")
	}
	kept := make(map[string]bool)
	used := append([]string{}, old.RetiredAliases...)
	for _, m := range old.Roots {
		used = append(used, m.Alias)
	}
	paths := make([]dirIdentity, len(req.Roots))
	for i, input := range req.Roots {
		if input.ID != "" {
			prior, found := member(old, input.ID)
			if !found || kept[input.ID] || prior != input {
				return Profile{}, ErrConflict
			}
			kept[input.ID] = true
			p.Roots[i] = prior
			continue
		}
		info, err := inspectDir(input.Path)
		if err != nil {
			return Profile{}, fmt.Errorf("第 %d 个文件夹：%w", i+1, err)
		}
		if i == req.MajorIndex && localKey(info.path) != localKey(info.canonical) {
			return Profile{}, fmt.Errorf("请选择主目录的真实位置，而不是链接或短路径：%w", ErrInvalid)
		}
		paths[i] = info
		name := aliasText(input.Alias)
		if name == "" {
			name = SuggestAlias(filepath.Base(info.path), used)
		}
		if !ValidAlias(name) {
			return Profile{}, fmt.Errorf("第 %d 行短名：%w", i+1, ErrInvalid)
		}
		for _, existing := range used {
			if aliasKey(existing) == aliasKey(name) {
				return Profile{}, fmt.Errorf("第 %d 行短名重复或已退役：%w", i+1, ErrConflict)
			}
		}
		used = append(used, name)
		p.Roots[i] = Member{ID: mint("r-"), Alias: name, Path: info.path}
	}
	for i := range p.Roots {
		for j := i + 1; j < len(p.Roots); j++ {
			if req.Roots[i].ID != "" && req.Roots[j].ID != "" {
				continue
			}
			left, right := paths[i], paths[j]
			var err error
			if left.info == nil {
				left, err = inspectDir(p.Roots[i].Path)
				if err != nil {
					return Profile{}, err
				}
			}
			if right.info == nil {
				right, err = inspectDir(p.Roots[j].Path)
				if err != nil {
					return Profile{}, err
				}
			}
			overlap, err := dirsOverlap(left, right)
			if err != nil {
				return Profile{}, err
			}
			if overlap {
				return Profile{}, fmt.Errorf("第 %d 与 %d 行：%w", i+1, j+1, ErrOverlap)
			}
		}
	}
	major := p.Roots[req.MajorIndex].ID
	if p.Major != "" && p.Major != major {
		return Profile{}, ErrConflict
	}
	p.Major = major
	for _, m := range old.Roots {
		if !kept[m.ID] {
			p.RetiredAliases = append(p.RetiredAliases, m.Alias)
		}
	}
	return p, nil
}

func (s Store) Remove(id string, revision int) (removed Profile, err error) {
	if id == "" || revision < 1 {
		return Profile{}, ErrInvalid
	}
	if path, e := s.path(); e == nil {
		if _, e := os.Lstat(path); errors.Is(e, os.ErrNotExist) {
			return Profile{}, ErrConflict
		}
	}
	err = s.update(func(state *catalog) (bool, error) {
		for idx, p := range state.Workspaces {
			if p.ID != id {
				continue
			}
			if p.Revision != revision {
				return false, ErrConflict
			}
			removed = p
			state.Workspaces = append(state.Workspaces[:idx], state.Workspaces[idx+1:]...)
			return true, nil
		}
		return false, ErrConflict
	})
	if err != nil {
		return Profile{}, err
	}
	return removed, nil
}

func (s Store) SaveProfile(req SaveRequest) (Profile, error) {
	p, _, err := s.Save(req)
	return p, err
}
