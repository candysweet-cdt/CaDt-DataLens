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
	profileFile             = "workspace-profiles.json"
	maxProfileBytes         = 4 << 20
	maxRoots                = 32
	maxProfiles             = 512
	maxRetiredDataLocations = 2048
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
	Version              int                   `json:"version"`
	Workspaces           []Profile             `json:"workspaces"`
	RetiredDataLocations []retiredDataLocation `json:"retiredDataLocations,omitempty"`
}

type SaveRequest struct {
	ID                    string       `json:"id"`
	ExpectedRevision      int          `json:"expectedRevision"`
	Name                  string       `json:"name"`
	Icon                  string       `json:"icon"`
	Color                 string       `json:"color"`
	MajorIndex            int          `json:"majorIndex"`
	Roots                 []Member     `json:"roots"`
	WorkspaceDataLocation DataLocation `json:"workspaceDataLocation,omitempty"`
	// ReleaseRetired lets an explicitly confirmed fresh/restored workspace
	// replace a retired catalog entry for the same project root. The retired
	// data itself stays on disk and in the history ledger.
	ReleaseRetired bool `json:"releaseRetired,omitempty"`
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
		return catalog{Version: 1, Workspaces: []Profile{}}, nil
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
	if state.Version != 1 || state.Workspaces == nil || len(state.Workspaces) > maxProfiles || len(state.RetiredDataLocations) > maxRetiredDataLocations {
		return false
	}
	ids := make(map[string]bool)
	majors := make(map[string]bool)
	for _, p := range state.Workspaces {
		location, err := normalizedDataLocation(p.WorkspaceDataLocation)
		if err != nil || (location == DataInApp && !validDataID(p.ID)) {
			return false
		}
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
	for _, old := range state.RetiredDataLocations {
		key := localKey(old.ProjectRoot)
		if !filepath.IsAbs(old.ProjectRoot) || !validDataID(old.WorkspaceID) || majors[key] || ids[old.WorkspaceID] {
			return false
		}
		majors[key], ids[old.WorkspaceID] = true, true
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
	return s.saveInternal(req, "", false)
}

// saveAdopted saves a new external-storage workspace whose project data was
// explicitly published to the app container by the migrator. The adoption
// guard of an ordinary save does not apply here: the data was confirmed and
// copied before this call, so nothing is stranded.
func (s Store) saveAdopted(req SaveRequest, reservedID string) (Profile, error) {
	saved, _, err := s.saveInternal(req, reservedID, true)
	return saved, err
}

// saveInternal is the shared body of every save. reservedID replaces the
// minted workspace id for an adopted new workspace; allowAdoption skips the
// guard that refuses to strand project-local data. Every other check stays
// exactly as an ordinary save performs it.
func (s Store) saveInternal(req SaveRequest, reservedID string, allowAdoption bool) (saved Profile, changed bool, err error) {
	req.Name = strings.TrimSpace(req.Name)
	if !validMetadata(req.Name, req.Icon, req.Color) || len(req.Roots) < 1 || len(req.Roots) > maxRoots ||
		req.MajorIndex < 0 || req.MajorIndex >= len(req.Roots) || (req.ID == "") != (req.ExpectedRevision == 0) ||
		(reservedID != "" && req.ID != "") {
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
		releaseKey := ""
		if oldIdx < 0 {
			key := localKey(req.Roots[req.MajorIndex].Path)
			for _, retired := range state.RetiredDataLocations {
				if localKey(retired.ProjectRoot) == key {
					if !req.ReleaseRetired {
						return false, ErrDataNeedsRebind
					}
					releaseKey = key
				}
			}
		}
		if oldIdx >= 0 {
			// An existing workspace keeps the storage location it was saved
			// with. Switching it requires the explicit migration flow, so an
			// ordinary save must not move data by itself.
			if req.WorkspaceDataLocation != "" {
				requested, e := normalizedDataLocation(req.WorkspaceDataLocation)
				if e != nil {
					return false, ErrInvalid
				}
				current, _ := normalizedDataLocation(old.WorkspaceDataLocation)
				if requested != current {
					return false, ErrDataNeedsMigration
				}
			}
		} else if req.WorkspaceDataLocation != "" {
			// A new workspace picks its storage location freely: there is no
			// previous location to migrate away from.
			if _, e := normalizedDataLocation(req.WorkspaceDataLocation); e != nil {
				return false, ErrInvalid
			}
		}
		profile, err := compose(old, req, reservedID)
		if err != nil {
			return false, err
		}
		if oldIdx < 0 && releaseKey != "" {
			// The user explicitly chose to create a fresh (or restored)
			// workspace at this project root. Release the catalog link while
			// keeping the old data available through the history ledger.
			keptRetired := state.RetiredDataLocations[:0]
			for _, retired := range state.RetiredDataLocations {
				if localKey(retired.ProjectRoot) != releaseKey {
					keptRetired = append(keptRetired, retired)
				}
			}
			state.RetiredDataLocations = keptRetired
		}
		if oldIdx < 0 && !allowAdoption {
			// A first external-storage workspace must not strand data that
			// already sits in the project directory. The caller has to adopt
			// it explicitly instead of losing it silently.
			location, _ := normalizedDataLocation(profile.WorkspaceDataLocation)
			if location == DataInApp {
				hasData, e := projectHasData(profile.Roots[req.MajorIndex].Path)
				if e != nil {
					return false, e
				}
				if hasData {
					return false, ErrDataNeedsAdoption
				}
			}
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

func compose(old Profile, req SaveRequest, reservedID string) (Profile, error) {
	location, locErr := normalizedDataLocation(req.WorkspaceDataLocation)
	if locErr != nil {
		return Profile{}, ErrInvalid
	}
	if old.ID != "" {
		current, err := normalizedDataLocation(old.WorkspaceDataLocation)
		if err != nil {
			return Profile{}, ErrUnavailable
		}
		location = current
	}
	p := Profile{ID: old.ID, Revision: old.Revision + 1, Name: req.Name, Icon: req.Icon, Color: req.Color,
		Major: old.Major, WorkspaceDataLocation: location, RetiredAliases: append([]string{}, old.RetiredAliases...), Roots: make([]Member, len(req.Roots))}
	if p.ID == "" {
		if reservedID != "" {
			// A reserved id must still look like a minted one; a caller that
			// hands over a malformed id must not reach the catalog.
			if !validDataID(reservedID) {
				return Profile{}, ErrInvalid
			}
			p.ID = reservedID
		} else {
			p.ID = mint("ws-")
		}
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
			if p.WorkspaceDataLocation == DataInApp {
				major, _ := member(p, p.Major)
				state.RetiredDataLocations = append(state.RetiredDataLocations, retiredDataLocation{ProjectRoot: major.Path, WorkspaceID: p.ID})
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
	if removed.WorkspaceDataLocation == DataInApp {
		major, _ := member(removed, removed.Major)
		_ = s.updateHistory(func(state *DataHistory) (bool, error) {
			record := DataRecord{WorkspaceID: removed.ID}
			if existing := findDataRecord(state, removed.ID); existing != nil {
				record = *existing
			}
			record.Name, record.Icon, record.Color = removed.Name, removed.Icon, removed.Color
			record.MajorPath = major.Path
			record.CurrentLocation = DataInApp
			record.CurrentRoot = filepath.Join(s.Root, "workspaces", removed.ID, ".cadt")
			record.LastRevision = removed.Revision
			record.Removed, record.RemovedAt = true, nowMillis()
			upsertDataRecord(state, record)
			return true, nil
		})
	}
	return removed, nil
}

func (s Store) SaveProfile(req SaveRequest) (Profile, error) {
	p, _, err := s.Save(req)
	return p, err
}

// bumpDataRevision advances a profile revision after its data content was
// replaced by an import/restore. Metadata stays intact; every window holding
// the old revision refreshes its caches.
func (s Store) bumpDataRevision(id string, expectedRevision int, mutate func(*Profile)) (Profile, error) {
	if id == "" || expectedRevision < 1 {
		return Profile{}, ErrInvalid
	}
	var saved Profile
	err := s.update(func(state *catalog) (bool, error) {
		for i, item := range state.Workspaces {
			if item.ID != id {
				continue
			}
			if item.Revision != expectedRevision {
				return false, ErrConflict
			}
			if mutate != nil {
				mutate(&item)
			}
			item.Revision++
			state.Workspaces[i] = item
			saved = item
			return true, nil
		}
		return false, ErrConflict
	})
	if err != nil {
		return Profile{}, err
	}
	return saved, nil
}
