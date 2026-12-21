package workspaceprofile

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// dataStoreFixture builds a store whose application data root lives outside
// the project directories, so both storage modes stay observable.
func dataStoreFixture(t *testing.T) (Store, string) {
	t.Helper()
	base := t.TempDir()
	s := Store{Root: filepath.Join(base, "appdata"),
		LockWriter: func(string) (func(), error) { return func() {}, nil }}
	if err := os.MkdirAll(s.Root, 0o700); err != nil {
		t.Fatal(err)
	}
	return s, base
}

func projectDir(t *testing.T, base, name string) string {
	t.Helper()
	path := filepath.Join(base, name)
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

// TestCreateWorkspaceWithExternalDataLocation covers the reported failure:
// creating a workspace whose data lives outside the project must succeed.
func TestCreateWorkspaceWithExternalDataLocation(t *testing.T) {
	s, base := dataStoreFixture(t)
	project := projectDir(t, base, "probe")

	p, err := s.SaveProfile(SaveRequest{
		Name: "probe", WorkspaceDataLocation: DataInApp, Roots: []Member{{Path: project}},
	})
	if err != nil {
		t.Fatalf("creating an external workspace failed: %v", err)
	}
	if p.WorkspaceDataLocation != DataInApp {
		t.Fatalf("unexpected location %s", p.WorkspaceDataLocation)
	}
	if p.ID == "" || p.Revision != 1 {
		t.Fatalf("profile identity missing: %#v", p)
	}
	// The project directory must not grow a local .cadt directory.
	if _, err := os.Lstat(filepath.Join(project, ".cadt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("project gained a local data directory: %v", err)
	}
	// Reloading the catalog (fresh store = restarted application) keeps the
	// external location and points at the application data root.
	reopened := Store{Root: s.Root, LockWriter: s.LockWriter}
	roots, err := reopened.ResolveDataRoots(project)
	if err != nil {
		t.Fatal(err)
	}
	if roots.Location != DataInApp || roots.WorkspaceID != p.ID {
		t.Fatalf("reloaded profile lost its location: %#v", roots)
	}
	want := filepath.Join(s.Root, "workspaces", p.ID, ".cadt")
	if roots.WorkspaceDataRoot != want {
		t.Fatalf("data root %s, want %s", roots.WorkspaceDataRoot, want)
	}
	if _, err := os.Lstat(roots.WorkspaceDataRoot); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("resolution created the data directory: %v", err)
	}
}

// TestCreateWorkspaceWithProjectDataLocation keeps the default behaviour.
func TestCreateWorkspaceWithProjectDataLocation(t *testing.T) {
	s, base := dataStoreFixture(t)
	project := projectDir(t, base, "project")

	p, err := s.SaveProfile(SaveRequest{Name: "project", Roots: []Member{{Path: project}}})
	if err != nil {
		t.Fatal(err)
	}
	if p.WorkspaceDataLocation != DataInProject {
		t.Fatalf("unexpected location %s", p.WorkspaceDataLocation)
	}
	roots, err := s.ResolveDataRoots(project)
	if err != nil {
		t.Fatal(err)
	}
	if roots.Location != DataInProject || roots.WorkspaceDataRoot != filepath.Join(project, ".cadt") {
		t.Fatalf("project data root changed: %#v", roots)
	}
}

// TestExistingWorkspaceCannotSwitchLocationByOrdinarySave keeps the
// migration guard for both directions.
func TestExistingWorkspaceCannotSwitchLocationByOrdinarySave(t *testing.T) {
	s, base := dataStoreFixture(t)
	project := projectDir(t, base, "project")
	p, err := s.SaveProfile(SaveRequest{Name: "project", Roots: []Member{{Path: project}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Save(SaveRequest{ID: p.ID, ExpectedRevision: p.Revision, Name: p.Name,
		Roots: p.Roots, WorkspaceDataLocation: DataInApp}); !errors.Is(err, ErrDataNeedsMigration) {
		t.Fatalf("project workspace switched to app storage: %v", err)
	}
	roots, err := s.ResolveDataRoots(project)
	if err != nil || roots.Location != DataInProject || roots.Revision != p.Revision {
		t.Fatalf("failed save changed the data roots: %#v, %v", roots, err)
	}

	external, err := s.SaveProfile(SaveRequest{Name: "external", WorkspaceDataLocation: DataInApp,
		Roots: []Member{{Path: projectDir(t, base, "external")}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Save(SaveRequest{ID: external.ID, ExpectedRevision: external.Revision,
		Name: external.Name, Roots: external.Roots, WorkspaceDataLocation: DataInProject}); !errors.Is(err, ErrDataNeedsMigration) {
		t.Fatalf("app workspace switched to project storage: %v", err)
	}
}

// TestCosmeticEditsKeepStorageLocation proves that renaming, restyling or
// adding a member never relocates workspace data.
func TestCosmeticEditsKeepStorageLocation(t *testing.T) {
	s, base := dataStoreFixture(t)
	project := projectDir(t, base, "project")
	extra := projectDir(t, base, "extra")
	p, err := s.SaveProfile(SaveRequest{Name: "project", Roots: []Member{{Path: project}}})
	if err != nil {
		t.Fatal(err)
	}
	renamed, changed, err := s.Save(SaveRequest{ID: p.ID, ExpectedRevision: p.Revision, Name: "renamed",
		Icon: "code", Color: "teal", Roots: p.Roots})
	if err != nil || !changed {
		t.Fatalf("cosmetic save failed: %v", err)
	}
	if renamed.WorkspaceDataLocation != DataInProject {
		t.Fatalf("cosmetic edit moved the data: %s", renamed.WorkspaceDataLocation)
	}
	withMember, changed, err := s.Save(SaveRequest{ID: renamed.ID, ExpectedRevision: renamed.Revision,
		Name: renamed.Name, Icon: renamed.Icon, Color: renamed.Color, MajorIndex: 0,
		Roots: []Member{renamed.Roots[0], {Path: extra}}})
	if err != nil || !changed {
		t.Fatalf("adding a member failed: %v", err)
	}
	if withMember.WorkspaceDataLocation != DataInProject {
		t.Fatalf("adding a member moved the data: %s", withMember.WorkspaceDataLocation)
	}
}

// TestLegacyProfileWithoutLocationStaysCompatible loads a configuration file
// written before the storage-location field existed.
func TestLegacyProfileWithoutLocationStaysCompatible(t *testing.T) {
	s, base := dataStoreFixture(t)
	project := projectDir(t, base, "legacy")
	id := "ws-" + strings.Repeat("b", 32)
	rootID := "r-legacy"
	catalog := catalog{Version: 1, Workspaces: []Profile{{
		ID: id, Revision: 1, Name: "legacy", Icon: "folder", Color: "blue", Major: rootID,
		Roots: []Member{{ID: rootID, Alias: "web", Path: project}},
	}}}
	payload, err := json.MarshalIndent(catalog, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path, err := s.path()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	roots, err := s.ResolveDataRoots(project)
	if err != nil || roots.Location != DataInProject {
		t.Fatalf("legacy profile lost its location: %#v, %v", roots, err)
	}
	saved, changed, err := s.Save(SaveRequest{ID: id, ExpectedRevision: 1, Name: "legacy-2",
		Roots: []Member{{ID: rootID, Alias: "web", Path: project}}})
	if err != nil || !changed {
		t.Fatalf("saving a legacy profile failed: %v", err)
	}
	if saved.WorkspaceDataLocation != DataInProject {
		t.Fatalf("legacy profile changed location: %s", saved.WorkspaceDataLocation)
	}
	if _, _, err := s.Save(SaveRequest{ID: id, ExpectedRevision: saved.Revision, Name: "legacy-3",
		Roots: saved.Roots, WorkspaceDataLocation: DataInApp}); !errors.Is(err, ErrDataNeedsMigration) {
		t.Fatalf("legacy profile switched storage without migration: %v", err)
	}
}

// TestNewExternalWorkspaceRefusesToStrandProjectData covers a project that
// already holds data: the caller must adopt it, never lose it silently.
func TestNewExternalWorkspaceRefusesToStrandProjectData(t *testing.T) {
	s, base := dataStoreFixture(t)
	project := projectDir(t, base, "project")
	if err := os.MkdirAll(filepath.Join(project, ".cadt", "memory"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, ".cadt", "memory", "MEMORY.md"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveProfile(SaveRequest{Name: "external", WorkspaceDataLocation: DataInApp,
		Roots: []Member{{Path: project}}}); !errors.Is(err, ErrDataNeedsAdoption) {
		t.Fatalf("project data was stranded: %v", err)
	}
	// The same project still works when the data stays in the project.
	p, err := s.SaveProfile(SaveRequest{Name: "project", Roots: []Member{{Path: project}}})
	if err != nil {
		t.Fatal(err)
	}
	if p.WorkspaceDataLocation != DataInProject {
		t.Fatalf("unexpected location %s", p.WorkspaceDataLocation)
	}
	if _, err := os.Stat(filepath.Join(project, ".cadt", "memory", "MEMORY.md")); err != nil {
		t.Fatalf("existing project data was removed: %v", err)
	}
}

// TestEmptyProjectDataDirectoryDoesNotBlockExternalCreation keeps an empty
// leftover directory from blocking a first external workspace.
func TestEmptyProjectDataDirectoryDoesNotBlockExternalCreation(t *testing.T) {
	s, base := dataStoreFixture(t)
	project := projectDir(t, base, "project")
	if err := os.MkdirAll(filepath.Join(project, ".cadt"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveProfile(SaveRequest{Name: "external", WorkspaceDataLocation: DataInApp,
		Roots: []Member{{Path: project}}}); err != nil {
		t.Fatalf("empty directory blocked the first external workspace: %v", err)
	}
}
