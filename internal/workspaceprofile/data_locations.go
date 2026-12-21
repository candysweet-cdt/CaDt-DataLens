// Workspace storage policy separates the durable project identity from where
// DataLens keeps project-private state. None of these descriptors is an access grant.
package workspaceprofile

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// DataLocation is stored with profile metadata, never with a session.
type DataLocation string

const (
	DataInProject DataLocation = "project"
	DataInApp     DataLocation = "app"
)

var (
	ErrDataNeedsMigration = errors.New("更改工作区数据存放位置前须核对并完成迁移")
	ErrDataNeedsRebind    = errors.New("此目录保留有解除关联的外置工作区数据，请先核对来源并明确导入")
	// ErrDataNeedsAdoption marks project-local data that a new external
	// workspace would otherwise strand. The caller must migrate it or keep
	// it in the project; dropping it silently is never allowed.
	ErrDataNeedsAdoption = errors.New("主目录内已有工作区数据，请先迁移到应用数据目录或改回保存在主目录")
)

type retiredDataLocation struct {
	ProjectRoot string `json:"projectRoot"`
	WorkspaceID string `json:"workspaceId"`
}

// DataRoots describes three different scopes; consumers must use the proper one.
// Resolution is read-only. A host still has to bind the descriptor and hold the
// write lease through an actual data operation; do not pass it to file tools.
type DataRoots struct {
	ProjectRoot       string       `json:"projectRoot"`
	WorkspaceDataRoot string       `json:"workspaceDataRoot"`
	MemberRoot        string       `json:"memberRoot"`
	WorkspaceID       string       `json:"workspaceId"`
	Revision          int          `json:"revision"`
	Location          DataLocation `json:"location"`
	Detached          bool         `json:"detached"`
}

func normalizedDataLocation(value DataLocation) (DataLocation, error) {
	switch value {
	case "", DataInProject:
		return DataInProject, nil
	case DataInApp:
		return DataInApp, nil
	default:
		return "", ErrUnavailable
	}
}

func validDataID(id string) bool {
	if !strings.HasPrefix(id, "ws-") || len(id) != len("ws-")+32 {
		return false
	}
	for _, c := range id[len("ws-"):] {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func locationRoots(appRoot, project, id string, location DataLocation) (DataRoots, error) {
	location, err := normalizedDataLocation(location)
	if err != nil || !filepath.IsAbs(project) {
		return DataRoots{}, ErrUnavailable
	}
	project = filepath.Clean(project)
	out := DataRoots{ProjectRoot: project, WorkspaceDataRoot: filepath.Join(project, ".cadt"),
		MemberRoot: project, WorkspaceID: id, Location: location}
	if location != DataInApp {
		return out, nil
	}
	if !validDataID(id) || !filepath.IsAbs(appRoot) ||
		storagePathContains(project, appRoot) || storagePathContains(appRoot, project) {
		return DataRoots{}, ErrUnavailable
	}
	out.WorkspaceDataRoot = filepath.Join(appRoot, "workspaces", id, ".cadt")
	return out, nil
}

// projectHasData reports whether the project directory already holds
// workspace-private data. An absent or empty directory carries nothing that
// a storage-location change could strand.
func projectHasData(project string) (bool, error) {
	entries, err := os.ReadDir(filepath.Join(project, ".cadt"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, ErrUnavailable
	}
	return len(entries) > 0, nil
}

// storagePathContains is a conservative lexical overlap check. Opening data
// for a migration additionally verifies physical directory identities.
func storagePathContains(parent, candidate string) bool {
	parent, candidate = localKey(parent), localKey(candidate)
	return parent == candidate || strings.HasPrefix(candidate, parent+"/")
}

func (s Store) loadStorageCatalog() (catalog, error) {
	path, err := s.path()
	if err != nil {
		return catalog{}, err
	}
	return readCatalog(path)
}

// canonicalPolicyRoot checks only the requested physical directory. Stored
// Major paths were already required to be canonical when created. Do not
// walk or stat every profile just to disambiguate a normal path.
func canonicalPolicyRoot(project string, state catalog) (string, dirIdentity, error) {
	possibleExternal := len(state.RetiredDataLocations) != 0
	for _, profile := range state.Workspaces {
		if profile.WorkspaceDataLocation == DataInApp {
			possibleExternal = true
			break
		}
	}
	if !possibleExternal {
		return project, dirIdentity{}, nil
	}
	identity, err := inspectDir(project)
	if err != nil {
		return "", dirIdentity{}, ErrUnavailable
	}
	return identity.canonical, identity, nil
}

func verifyPolicyMajor(saved string, incoming dirIdentity) error {
	if incoming.info == nil {
		return nil
	}
	actual, err := inspectDir(saved)
	if err != nil || localKey(actual.path) != localKey(actual.canonical) || !os.SameFile(incoming.info, actual.info) {
		return ErrUnavailable
	}
	return nil
}

func resolveDataPolicy(appRoot, project string, state catalog) (DataRoots, error) {
	if !filepath.IsAbs(project) {
		return DataRoots{}, ErrInvalid
	}
	canonical, identity, err := canonicalPolicyRoot(project, state)
	if err != nil {
		return DataRoots{}, err
	}
	key := localKey(canonical)
	for _, p := range state.Workspaces {
		m, _ := member(p, p.Major)
		if localKey(m.Path) != key {
			continue
		}
		if err := verifyPolicyMajor(m.Path, identity); err != nil {
			return DataRoots{}, err
		}
		paths, err := locationRoots(appRoot, m.Path, p.ID, p.WorkspaceDataLocation)
		if err != nil {
			return DataRoots{}, err
		}
		paths.Revision = p.Revision
		return paths, nil
	}
	for _, old := range state.RetiredDataLocations {
		if localKey(old.ProjectRoot) != key {
			continue
		}
		if err := verifyPolicyMajor(old.ProjectRoot, identity); err != nil {
			return DataRoots{}, err
		}
		paths, err := locationRoots(appRoot, old.ProjectRoot, old.WorkspaceID, DataInApp)
		if err != nil {
			return DataRoots{}, err
		}
		paths.Detached = true
		return paths, nil
	}
	return locationRoots(appRoot, project, "", DataInProject)
}

// ResolveDataRoots accepts the project identity already selected by the host,
// not a renderer-supplied location. No directory or file is created here.
// A damaged catalog deliberately does not become a legacy in-project write.
func (s Store) ResolveDataRoots(project string) (DataRoots, error) {
	state, err := s.loadStorageCatalog()
	if err != nil {
		return DataRoots{}, err
	}
	return resolveDataPolicy(s.Root, project, state)
}

// ResolveMemberDataRoots verifies the saved triple against the current revision
// without changing the project or data scope to the selected member directory.
func (s Store) ResolveMemberDataRoots(id string, revision int, memberID string) (DataRoots, error) {
	if id == "" || revision < 1 || memberID == "" {
		return DataRoots{}, ErrInvalid
	}
	state, err := s.loadStorageCatalog()
	if err != nil {
		return DataRoots{}, err
	}
	for _, p := range state.Workspaces {
		if p.ID != id {
			continue
		}
		m, ok := member(p, memberID)
		if !ok || p.Revision != revision {
			return DataRoots{}, ErrConflict
		}
		major, _ := member(p, p.Major)
		paths, err := resolveDataPolicy(s.Root, major.Path, state)
		if err != nil {
			return DataRoots{}, err
		}
		paths.MemberRoot = m.Path
		return paths, nil
	}
	return DataRoots{}, ErrConflict
}
