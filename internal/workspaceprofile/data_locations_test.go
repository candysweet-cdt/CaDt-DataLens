package workspaceprofile

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func dataPolicyFixture(t *testing.T) (Store, string, string, Profile) {
	t.Helper()
	base := t.TempDir()
	a, b := filepath.Join(base, "web", "src"), filepath.Join(base, "api", "src")
	for _, path := range []string{a, b} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	s := Store{Root: filepath.Join(base, "app"), LockWriter: func(string) (func(), error) { return func() {}, nil }}
	profile, _, err := s.Save(SaveRequest{Name: "same", Roots: []Member{{Path: a}, {Path: b}}})
	if err != nil {
		t.Fatal(err)
	}
	return s, a, b, profile
}

func testActivateDataPolicy(t *testing.T, s Store, id string) {
	t.Helper()
	if err := s.update(func(state *catalog) (bool, error) {
		for i := range state.Workspaces {
			if state.Workspaces[i].ID == id {
				state.Workspaces[i].WorkspaceDataLocation = DataInApp
				return true, nil
			}
		}
		return false, ErrConflict
	}); err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceDataPolicyLegacyDoesNotWrite(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "not-created")
	s := Store{Root: root}
	project := filepath.Join(base, "project")
	res, err := s.ResolveDataRoots(project)
	if err != nil || res.Location != DataInProject || res.MemberRoot != project ||
		res.ProjectRoot != project || res.WorkspaceDataRoot != filepath.Join(project, ".cadt") {
		t.Fatalf("legacy changed: %#v, %v", res, err)
	}
	for _, p := range []string{root, project} {
		if _, err := os.Lstat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("pure resolution created %s: %v", p, err)
		}
	}
}

func TestWorkspaceDataPolicyUsesSavedIdentityNotFolderName(t *testing.T) {
	s, a, b, p := dataPolicyFixture(t)
	second, _, err := s.Save(SaveRequest{Name: "same", Roots: []Member{{Path: b}}})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{p.ID, second.ID} {
		testActivateDataPolicy(t, s, id)
	}
	aScope, err := s.ResolveMemberDataRoots(p.ID, p.Revision, p.Roots[1].ID)
	if err != nil {
		t.Fatal(err)
	}
	bScope, err := s.ResolveDataRoots(b)
	if err != nil {
		t.Fatal(err)
	}
	if aScope.ProjectRoot != a || aScope.MemberRoot != b || aScope.Location != DataInApp ||
		aScope.WorkspaceDataRoot != filepath.Join(s.Root, "workspaces", p.ID, ".cadt") ||
		bScope.WorkspaceDataRoot == aScope.WorkspaceDataRoot || bScope.ProjectRoot != b {
		t.Fatalf("scope identities mixed: %#v, %#v", aScope, bScope)
	}
	if _, err := s.ResolveMemberDataRoots(p.ID, p.Revision+1, p.Roots[1].ID); !errors.Is(err, ErrConflict) {
		t.Fatalf("old revision accepted: %v", err)
	}
	for _, path := range []string{aScope.WorkspaceDataRoot, bScope.WorkspaceDataRoot, filepath.Join(a, ".cadt")} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("lookup made %s: %v", path, err)
		}
	}
}

func TestWorkspaceDataPolicyRemoveRetainsExternalLocation(t *testing.T) {
	s, a, _, p := dataPolicyFixture(t)
	testActivateDataPolicy(t, s, p.ID)
	renamed, ok, err := s.Save(SaveRequest{ID: p.ID, ExpectedRevision: p.Revision, Name: "renamed", Roots: p.Roots})
	if err != nil || !ok || renamed.WorkspaceDataLocation != DataInApp {
		t.Fatalf("old renderer lost persisted policy: %#v, %v", renamed, err)
	}
	if _, err := s.Remove(p.ID, renamed.Revision); err != nil {
		t.Fatal(err)
	}
	detached, err := s.ResolveDataRoots(a)
	if err != nil || !detached.Detached || detached.Location != DataInApp || detached.WorkspaceID != p.ID {
		t.Fatalf("removed profile fell back into project: %#v, %v", detached, err)
	}
	if _, _, err := s.Save(SaveRequest{Name: "same", Roots: []Member{{Path: a}}}); !errors.Is(err, ErrDataNeedsRebind) {
		t.Fatalf("ordinary recreate unexpectedly orphaned data: %v", err)
	}
}

func TestWorkspaceDataPolicyOrdinarySaveCannotSwitch(t *testing.T) {
	s, a, _, p := dataPolicyFixture(t)
	_, _, err := s.Save(SaveRequest{
		ID: p.ID, ExpectedRevision: p.Revision, Name: p.Name, Roots: p.Roots, WorkspaceDataLocation: DataInApp,
	})
	if !errors.Is(err, ErrDataNeedsMigration) {
		t.Fatalf("save bypassed migration: %v", err)
	}
	roots, err := s.ResolveDataRoots(a)
	if err != nil || roots.Location != DataInProject || roots.Revision != p.Revision {
		t.Fatalf("failed save changed roots: %#v, %v", roots, err)
	}
}

func TestWorkspaceDataPolicyRejectsUnknownOrEscapingLocations(t *testing.T) {
	base := t.TempDir()
	id := "ws-" + strings.Repeat("a", 32)
	for _, tc := range []struct {
		name, app, project, id string
		mode                   DataLocation
	}{
		{"unknown location", filepath.Join(base, "app"), filepath.Join(base, "project"), id, "other"},
		{"unsafe identity", filepath.Join(base, "app"), filepath.Join(base, "project"), "../global", DataInApp},
		{"app inside project", filepath.Join(base, "project", "app"), filepath.Join(base, "project"), id, DataInApp},
		{"project inside app", filepath.Join(base, "app"), filepath.Join(base, "app", "project"), id, DataInApp},
		{"missing app root", "", filepath.Join(base, "project"), id, DataInApp},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := locationRoots(tc.app, tc.project, tc.id, tc.mode); !errors.Is(err, ErrUnavailable) {
				t.Fatalf("unexpected result %v", err)
			}
		})
	}
	s, a, _, _ := dataPolicyFixture(t)
	p, _ := s.path()
	if err := os.WriteFile(p, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveDataRoots(a); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("damaged config became legacy fallback: %v", err)
	}
}
