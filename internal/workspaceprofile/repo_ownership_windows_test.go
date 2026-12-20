//go:build windows

package workspaceprofile

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func ownerFixtureLayout(t *testing.T, top string) string {
	t.Helper()
	m := addDir(t, top, ".git")
	addDir(t, m, "objects")
	addDir(t, m, "refs")
	ownerFixtureFile(t, m, "HEAD", "administrative file, content deliberately irrelevant\n")
	return m
}

func ownerFixtureFile(t *testing.T, dir, name, value string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0o600); err != nil {
		t.Fatal(err)
	}
}

func ownerFixtureLinked(t *testing.T, common, top, name string) string {
	t.Helper()
	b := filepath.Join(common, "worktrees")
	if err := os.MkdirAll(b, 0o700); err != nil {
		t.Fatal(err)
	}
	g := addDir(t, b, name)
	ownerFixtureFile(t, top, ".git", "gitdir: "+filepath.ToSlash(g)+"\n")
	ownerFixtureFile(t, g, "commondir", "../..\n")
	ownerFixtureFile(t, g, "gitdir", filepath.ToSlash(filepath.Join(top, ".git"))+"\n")
	ownerFixtureFile(t, g, "HEAD", "metadata file, no branch bytes used\n")
	return g
}

func TestRepoOwnershipGroupsByActualLayoutAndOnlyRegisteredRoots(t *testing.T) {
	base := t.TempDir()
	outer := addDir(t, base, "outer")
	common := ownerFixtureLayout(t, outer)
	front, docs := addDir(t, outer, "front"), addDir(t, outer, "docs")
	nested := addDir(t, outer, "service")
	ownerFixtureLayout(t, nested)
	linked := addDir(t, base, "linked")
	ownerFixtureLinked(t, common, linked, "owned")
	plain := addDir(t, base, "ordinary")
	ownerFixtureLayout(t, addDir(t, plain, "unregistered-child"))
	// A physically distinct repo may have the same folder basename.
	namesake := addDir(t, addDir(t, base, "other-parent"), "service")
	ownerFixtureLayout(t, namesake)

	store := testStore(t.TempDir())
	if _, _, err := store.Save(newRequest("overlap not supported by product storage", outer, front)); !errors.Is(err, ErrOverlap) {
		t.Fatal("fixture must not change the product overlap rule", err)
	}
	// Deliberately grant the upper root in this low-level topology fixture.
	// The normal settings UI rejects newly saved overlapping roots.
	p := Profile{ID: "explicit-anchor-fixture", Revision: 1, Name: "fixture", Major: "outer"}
	for i, root := range []string{outer, front, docs, nested, linked, plain, namesake} {
		id := []string{"outer", "front", "docs", "inner", "linked", "plain", "namesake"}[i]
		p.Roots = append(p.Roots, Member{ID: id, Alias: id, Path: root})
	}
	rows, err := inspectLocalRepoOwnership(context.Background(), p, store.Root)
	reply := RepoOwnershipReply{WorkspaceID: p.ID, Revision: p.Revision, Rows: rows}
	if err != nil || len(rows) != 7 {
		t.Fatal(reply, err)
	}
	top, a, b, c, d, e, f := rows[0], rows[1], rows[2], rows[3], rows[4], rows[5], rows[6]
	if !top.Primary || top.Kind != RepoOwnershipRepository || top.Relation != "root" || a.Primary || b.Primary || a.Kind != RepoOwnershipRepository || b.Kind != RepoOwnershipRepository || a.Relation != "within" || a.WorktreeGroup == "" || a.WorktreeGroup != b.WorktreeGroup || a.WorktreeGroup != top.WorktreeGroup {
		t.Fatal(top, a, b)
	}
	if c.Kind != RepoOwnershipRepository || c.Relation != "nested" || c.WorktreeGroup == a.WorktreeGroup {
		t.Fatal(c)
	}
	if d.Kind != RepoOwnershipLinked || d.Relation != "root" || d.WorktreeGroup == "" || d.WorktreeGroup == a.WorktreeGroup {
		t.Fatal(d)
	}
	if e.Kind != RepoOwnershipOrdinary || e.WorktreeGroup != "" || f.Kind != RepoOwnershipRepository || f.WorktreeGroup == c.WorktreeGroup {
		t.Fatal(e, f)
	}
	for i, row := range reply.Rows {
		if row.RootID != p.Roots[i].ID || row.Alias != p.Roots[i].Alias {
			t.Fatal(i, row)
		}
	}
	encoded, _ := json.Marshal(reply)
	js := string(encoded)
	for _, forbidden := range []string{".git", "remote", "HEAD", "branch", "objects", "refs", "path", "C:/", "C:\\", "gitdir", "commondir", "credential", "authority"} {
		if strings.Contains(js, forbidden) {
			t.Fatal("unexpected field/value in projection", js)
		}
	}
	again, err := inspectLocalRepoOwnership(context.Background(), p, store.Root)
	if err != nil || again[0].WorktreeGroup == a.WorktreeGroup {
		t.Fatal("worktree capability should not be a durable name", again, err)
	}
}

func TestRepoOwnershipRejectsBadMarkerExternalLinksAndOffline(t *testing.T) {
	base := t.TempDir()
	a := addDir(t, base, "approved")
	common := ownerFixtureLayout(t, a)
	fake := addDir(t, base, "fake-direct-marker")
	addDir(t, fake, ".git")
	badChild := fake
	badLink := addDir(t, base, "outside-anchor")
	private := addDir(t, base, "unapproved")
	outside := ownerFixtureLayout(t, private)
	ownerFixtureLinked(t, outside, badLink, "real-shape-unauthorized")
	unc := addDir(t, base, "unc-marker")
	ownerFixtureFile(t, unc, ".git", "gitdir: "+strings.Repeat("\\", 2)+"unavailable.invalid\\fixture\\.git\\worktrees\\x\n")
	broken := addDir(t, base, "broken-return")
	g := ownerFixtureLinked(t, common, broken, "broken")
	ownerFixtureFile(t, g, "gitdir", filepath.Join(fake, ".git")+"\n")
	offline := addDir(t, base, "removed-root")
	validLink := addDir(t, base, "approved-linked")
	ownerFixtureLinked(t, common, validLink, "approved-second")
	mainRoot := a
	store := testStore(t.TempDir())
	p, _, err := store.Save(newRequest("boundary fixture", mainRoot, badChild, badLink, unc, broken, offline, validLink))
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(offline); err != nil {
		t.Fatal(err)
	}
	got, err := store.InspectRepoOwnership(context.Background(), p.ID, p.Revision, func(Profile) bool { return true })
	if err != nil || len(got.Rows) != 7 {
		t.Fatal(got, err)
	}
	want := []RepoOwnershipKind{RepoOwnershipRepository, RepoOwnershipUnknown, RepoOwnershipUnknown, RepoOwnershipUnknown, RepoOwnershipUnknown, RepoOwnershipOffline, RepoOwnershipLinked}
	for i, kind := range want {
		if got.Rows[i].Kind != kind || i > 0 && i < 6 && got.Rows[i].WorktreeGroup != "" {
			t.Fatal(i, got.Rows[i])
		}
	}
	if got.Rows[0].WorktreeGroup == "" || got.Rows[6].WorktreeGroup == "" || got.Rows[0].WorktreeGroup == got.Rows[6].WorktreeGroup {
		t.Fatal("registered linked and primary layout must be independent", got.Rows)
	}
}

func TestRepoOwnershipRejectsReparseMarker(t *testing.T) {
	base := t.TempDir()
	main := addDir(t, base, "main")
	outside := ownerFixtureLayout(t, addDir(t, base, "outside"))
	if output, e := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", filepath.Join(main, ".git"), outside).CombinedOutput(); e != nil {
		t.Fatalf("junction fixture failed: %v (%s)", e, output)
	}
	store := testStore(t.TempDir())
	p, _, err := store.Save(newRequest("reparse fixture", main))
	if err != nil {
		t.Fatal(err)
	}
	r, err := store.InspectRepoOwnership(context.Background(), p.ID, p.Revision, func(Profile) bool { return true })
	if err != nil || len(r.Rows) != 1 || r.Rows[0].Kind != RepoOwnershipUnknown || r.Rows[0].WorktreeGroup != "" {
		t.Fatal(r, err)
	}
}

func TestRepoOwnershipDropsCancelledStaleOrRetiredObservation(t *testing.T) {
	base := t.TempDir()
	main := addDir(t, base, "normal")
	extra := addDir(t, base, "another")
	ownerFixtureLayout(t, main)
	ownerFixtureLayout(t, extra)
	s := testStore(t.TempDir())
	p, _, err := s.Save(newRequest("cancel fixture", main, extra))
	if err != nil {
		t.Fatal(err)
	}
	check := func(ctx context.Context, want error, current func(Profile) bool) {
		t.Helper()
		r, err := s.InspectRepoOwnership(ctx, p.ID, p.Revision, current)
		if !errors.Is(err, want) || r.Rows != nil || r.WorkspaceID != "" {
			t.Fatal(r, err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	check(ctx, ErrUnavailable, func(Profile) bool { cancel(); return true })
	calls := 0
	check(context.Background(), ErrUnavailable, func(Profile) bool { calls++; return calls == 1 })
	if calls != 2 {
		t.Fatal("missing end-of-request authority check", calls)
	}
	check(context.Background(), ErrConflict, func(Profile) bool {
		if _, _, e := s.Save(editRequest(p, "revoked extra", p.Roots[0])); e != nil {
			t.Fatal(e)
		}
		return true
	})
	if _, err = os.Stat(extra); err != nil {
		t.Fatal("removing profile member didn't leave physical repo alone", err)
	}
	calls = 0
	check(context.Background(), ErrConflict, func(Profile) bool { calls++; return true })
	if calls != 0 {
		t.Fatal("stale request touched the authority callback")
	}
}

// The parent deliberately holds a strong well-formed marker. A malformed
// marker would let an attempted out-of-scope Lstat look like a safe result.
func TestRepoOwnershipNeverProbesUnregisteredParentMarker(t *testing.T) {
	base := t.TempDir()
	outside := addDir(t, base, "unregistered-repo-top")
	ownerFixtureLayout(t, outside)
	left, right := addDir(t, outside, "left"), addDir(t, outside, "right")
	ctx := context.Background()
	a, e := ownerDir(ctx, left, true)
	if e != nil {
		t.Fatal(e)
	}
	b, e := ownerDir(ctx, right, true)
	if e != nil {
		t.Fatal(e)
	}
	var visited []string
	read := func(r *os.Root, top dirIdentity) (os.FileInfo, error) {
		visited = append(visited, top.canonical)
		if !ownerSame(top, a) && !ownerSame(top, b) {
			t.Fatal("out-of-scope Git metadata probe")
		}
		return r.Lstat(".git")
	}
	x, y := ownerReadMarker(ctx, a, []dirIdentity{a, b}, read), ownerReadMarker(ctx, b, []dirIdentity{a, b}, read)
	if len(visited) != 2 || x.kind != RepoOwnershipOrdinary || y.kind != RepoOwnershipOrdinary || x.top.info != nil || y.top.info != nil {
		t.Fatal("shared parent leaked its repository layout", visited, x, y)
	}
	s := testStore(t.TempDir())
	p, _, e := s.Save(newRequest("separately registered sibling roots", left, right))
	if e != nil {
		t.Fatal(e)
	}
	result, e := s.InspectRepoOwnership(ctx, p.ID, p.Revision, func(Profile) bool { return true })
	if e != nil || len(result.Rows) != 2 || result.Rows[0].Kind != RepoOwnershipOrdinary || result.Rows[1].Kind != RepoOwnershipOrdinary || result.Rows[0].WorktreeGroup != "" || result.Rows[1].WorktreeGroup != "" {
		t.Fatal("product projection must not claim same worktree beyond stored scope", result, e)
	}
}
