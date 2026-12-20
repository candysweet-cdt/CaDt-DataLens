//go:build windows

package workspaceprofile

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func searchFixture(t *testing.T) (Store, Profile) {
	t.Helper()
	host := t.TempDir()
	secondary := addDir(t, host, "secondary")
	primary := addDir(t, host, "primary")
	third := addDir(t, host, "third")
	draft := newRequest("Literal fixture", secondary, primary, third)
	draft.MajorIndex = 1
	for _, root := range []string{secondary, primary, third} {
		addDir(t, root, "src")
	}
	store := testStore(t.TempDir())
	profile, _, err := store.Save(draft)
	if err != nil {
		t.Fatal(err)
	}
	if profile.Major != profile.Roots[1].ID {
		t.Fatal("bad fixture: major must not be first in configuration")
	}
	return store, profile
}

func searchFile(t *testing.T, root, relative string, data []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(relative)), data, 0600); err != nil {
		t.Fatal(err)
	}
}

func searchRequest(p Profile, kind WorkspaceSearchKind, query string) WorkspaceSearchRequest {
	return WorkspaceSearchRequest{WorkspaceID: p.ID, Revision: p.Revision, Kind: kind, Query: query}
}

func TestWorkspaceSearchSavedScopesAndOpaqueReferences(t *testing.T) {
	s, p := searchFixture(t)
	a, b, c := p.Roots[0], p.Roots[1], p.Roots[2]
	searchFile(t, a.Path, "src/config.json", []byte("pre\r\n雪Needle\r\n"))
	searchFile(t, b.Path, "src/config.json", []byte("\xef\xbb\xbf雪needle\n"))
	searchFile(t, c.Path, "src/other.json", []byte("ordinary"))
	q := searchRequest(p, WorkspaceSearchText, "雪NEEDLE")
	major, err := s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || len(major.Results) != 1 || len(major.Sources) != 1 ||
		major.Results[0].RootID != b.ID || major.Results[0].Line != 1 {
		t.Fatalf("default major search: %+v, %v", major, err)
	}
	q.Scope, q.RootID = WorkspaceSearchMember, a.ID
	chosen, err := s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || len(chosen.Results) != 1 || len(chosen.Sources) != 1 ||
		chosen.Results[0].RootID != a.ID || chosen.Results[0].Line != 2 {
		t.Fatalf("chosen member search: %+v, %v", chosen, err)
	}
	q.Scope, q.RootID = WorkspaceSearchAll, ""
	all, err := s.FindWorkspaceLiteral(context.Background(), q)
	expected := []WorkspaceSearchHit{
		{Reference: Reference{p.ID, b.ID, "src/config.json"}, DisplayPath: b.Alias + "::src/config.json", Line: 1},
		{Reference: Reference{p.ID, a.ID, "src/config.json"}, DisplayPath: a.Alias + "::src/config.json", Line: 2},
	}
	if err != nil || all.ReachedLimit || !reflect.DeepEqual(all.Results, expected) || len(all.Sources) != 3 ||
		all.Sources[0].RootID != b.ID || all.Sources[1].RootID != a.ID || all.Sources[2].RootID != c.ID {
		t.Fatalf("all sources selection/order: %+v, %v", all, err)
	}
	payload, _ := json.Marshal(all)
	if strings.Contains(string(payload), strings.ReplaceAll(a.Path, "\\", "\\\\")) ||
		strings.Contains(string(payload), "雪Needle") || strings.Contains(string(payload), "雪needle") {
		t.Fatalf("response exposed disk path or contents: %s", payload)
	}
	q.Kind, q.Query = WorkspaceSearchName, "ConFig"
	names, err := s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || len(names.Results) != 2 || names.Results[0].Line != 0 || names.Results[1].Line != 0 {
		t.Fatalf("name matches: %+v, %v", names, err)
	}
	q.CaseSensitive = true
	names, err = s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || len(names.Results) != 0 {
		t.Fatalf("case-sensitive names: %+v, %v", names, err)
	}
}

func TestWorkspaceSearchHardLimitAndUnsearchedSources(t *testing.T) {
	s, p := searchFixture(t)
	major := p.Roots[1]
	searchFile(t, major.Path, "src/many.txt", []byte(strings.Repeat("marker\n", 440)))
	// A skipped root is not even opened: if it were probed, it would be offline.
	if err := os.Rename(p.Roots[0].Path, p.Roots[0].Path+"-off"); err != nil {
		t.Fatal(err)
	}
	q := searchRequest(p, WorkspaceSearchText, "marker")
	q.Scope, q.Limit = WorkspaceSearchAll, 10000
	got, err := s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || got.Limit != 400 || !got.ReachedLimit || len(got.Results) != 400 || len(got.Sources) != 3 {
		t.Fatalf("cap: results %d, sources %+v, %v", len(got.Results), got.Sources, err)
	}
	if got.Sources[0].State != WorkspaceSearchPartial || got.Sources[0].Reason != WorkspaceSearchResultLimit ||
		got.Results[0].Line != 1 || got.Results[399].Line != 400 {
		t.Fatalf("major cap: %+v, %#v", got.Sources[0], got.Results[399])
	}
	for _, source := range got.Sources[1:] {
		if source.State != WorkspaceSearchSkipped || source.Reason != WorkspaceSearchResultLimit ||
			source.ExaminedEntries != 0 || source.ExaminedDirectories != 0 || source.ScannedBytes != 0 {
			t.Fatalf("post-cap source was probed: %+v", source)
		}
	}
}

func TestWorkspaceSearchBudgetFairnessAndOffline(t *testing.T) {
	s, p := searchFixture(t)
	a, b, c := p.Roots[0], p.Roots[1], p.Roots[2]
	chunk := []byte(strings.Repeat("non-match ", 7000))
	for i := 0; i < 36; i++ {
		name := string('a'+rune(i/26)) + string('a'+rune(i%26)) + ".txt"
		searchFile(t, b.Path, "src/"+name, chunk)
	}
	searchFile(t, a.Path, "src/small.txt", []byte("needle in small member\n"))
	if err := os.Rename(c.Path, c.Path+"-offline"); err != nil {
		t.Fatal(err)
	}
	q := searchRequest(p, WorkspaceSearchText, "needle")
	q.Scope = WorkspaceSearchAll
	output, err := s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || len(output.Results) != 1 || output.Results[0].RootID != a.ID || len(output.Sources) != 3 {
		t.Fatalf("fair source order: %+v, %v", output, err)
	}
	big, small, offline := output.Sources[0], output.Sources[1], output.Sources[2]
	if big.RootID != b.ID || big.Reason != WorkspaceSearchScanLimit ||
		big.ScannedBytes <= 0 || big.ScannedBytes > workspaceSearchBudgetFor(3).bytes ||
		small.RootID != a.ID || small.State != WorkspaceSearchSearched ||
		offline.RootID != c.ID || offline.State != WorkspaceSearchSkipped || offline.Reason != WorkspaceSearchOffline {
		t.Fatalf("bounded budgets/offline status: %+v", output.Sources)
	}
	for n := 1; n <= maxRoots; n++ {
		quota := workspaceSearchBudgetFor(n)
		if quota.bytes*n > workspaceSearchTotalBytes || quota.entries*n > workspaceSearchTotalEntries ||
			quota.directories*n > workspaceSearchTotalDirectories || quota.directories == 0 || quota.bytes == 0 {
			t.Fatalf("wrong global quota n=%d: %+v", n, quota)
		}
	}
}

func TestWorkspaceSearchRejectsLinksProtectedTreesAndNonText(t *testing.T) {
	s, p := searchFixture(t)
	b := p.Roots[1]
	outside := t.TempDir()
	searchFile(t, outside, "plain.txt", []byte("out needle"))
	browseJunction(t, filepath.Join(b.Path, "outside-needle"), outside)
	for _, x := range []string{".git", ".cadt"} {
		addDir(t, b.Path, x)
		searchFile(t, b.Path, x+"/forbidden-needle.txt", []byte("protected needle"))
	}
	if err := os.Link(filepath.Join(outside, "plain.txt"), filepath.Join(b.Path, "src", "hard-needle.txt")); err != nil {
		t.Fatal(err)
	}
	searchFile(t, b.Path, "src/broken.txt", append([]byte("needle "), 0xff))
	searchFile(t, b.Path, "src/binary.dat", []byte("needle\x00binary"))
	searchFile(t, b.Path, "src/wide.txt", []byte(strings.Repeat("needle", 20000)))
	searchFile(t, b.Path, "src/safe-needle.txt", []byte("good needle\n"))
	q := searchRequest(p, WorkspaceSearchText, "needle")
	textHits, err := s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || len(textHits.Results) != 1 || textHits.Results[0].RelativePath != "src/safe-needle.txt" ||
		len(textHits.Sources) != 1 || textHits.Sources[0].SkippedNonText != 2 || textHits.Sources[0].SkippedOversize != 1 ||
		textHits.Sources[0].SkippedProtected != 4 {
		t.Fatalf("protected projection: %+v, %v", textHits, err)
	}
	q.Kind = WorkspaceSearchName
	names, err := s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || len(names.Results) != 1 || names.Results[0].RelativePath != "src/safe-needle.txt" {
		t.Fatalf("name probe followed mapped content: %+v, %v", names, err)
	}
}

type workspaceSearchRaceContext struct {
	context.Context
	at    int
	reads int
	hook  func()
}

func (c *workspaceSearchRaceContext) Err() error {
	c.reads++
	if c.reads == c.at {
		c.hook()
	}
	return c.Context.Err()
}

func TestWorkspaceSearchCancellationRevocationAndBadScopes(t *testing.T) {
	s, p := searchFixture(t)
	q := searchRequest(p, WorkspaceSearchName, "notice")
	q.Scope = WorkspaceSearchAll
	b := p.Roots[1]
	searchFile(t, b.Path, "src/notice.txt", []byte("needle"))
	ctx, cancel := context.WithCancel(context.Background())
	c := &workspaceSearchRaceContext{Context: ctx, at: 4, hook: cancel}
	if reply, err := s.FindWorkspaceLiteral(c, q); !errors.Is(err, context.Canceled) || reply.Results != nil || reply.Sources != nil {
		t.Fatalf("canceled result exposed: %+v,%v", reply, err)
	}
	for _, bad := range []WorkspaceSearchRequest{
		{WorkspaceID: q.WorkspaceID, Revision: q.Revision, Query: "notice", Scope: "mystery", Kind: q.Kind},
		{WorkspaceID: q.WorkspaceID, Revision: q.Revision, Query: "notice", Scope: WorkspaceSearchAll, RootID: b.ID, Kind: q.Kind},
		{WorkspaceID: q.WorkspaceID, Revision: q.Revision, Query: "notice", Scope: WorkspaceSearchMember, RootID: "removed", Kind: q.Kind},
		{WorkspaceID: q.WorkspaceID, Revision: q.Revision, Query: "notice", Scope: WorkspaceSearchAll, Kind: "regex"},
		{WorkspaceID: q.WorkspaceID, Revision: q.Revision + 1, Query: "notice", Scope: WorkspaceSearchAll, Kind: q.Kind},
	} {
		if reply, err := s.FindWorkspaceLiteral(context.Background(), bad); err == nil || reply.Results != nil || reply.Sources != nil {
			t.Fatalf("bad scope fell back: %+v,%v", reply, err)
		}
	}
	c = &workspaceSearchRaceContext{Context: context.Background(), at: 4, hook: func() {
		if _, err := s.Remove(p.ID, p.Revision); err != nil {
			t.Fatal(err)
		}
	}}
	for _, testCtx := range []context.Context{c, context.Background()} {
		if reply, err := s.FindWorkspaceLiteral(testCtx, q); !errors.Is(err, ErrConflict) || reply.Results != nil || reply.Sources != nil {
			t.Fatalf("revoked source returned stale results: %+v,%v", reply, err)
		}
	}
}

func TestWorkspaceSearchProtectedOfflineRootCannotFallback(t *testing.T) {
	s, p := searchFixture(t)
	ordinary := p.Roots[0]
	outside := t.TempDir()
	searchFile(t, outside, "hit.txt", []byte("needle"))
	if err := os.Rename(ordinary.Path, ordinary.Path+"-held"); err != nil {
		t.Fatal(err)
	}
	browseJunction(t, ordinary.Path, outside)
	q := searchRequest(p, WorkspaceSearchText, "needle")
	q.Scope, q.RootID = WorkspaceSearchMember, ordinary.ID
	result, err := s.FindWorkspaceLiteral(context.Background(), q)
	if err != nil || len(result.Results) != 0 || len(result.Sources) != 1 ||
		result.Sources[0].State != WorkspaceSearchSkipped || result.Sources[0].Reason != WorkspaceSearchProtected {
		t.Fatalf("changed member root traversed: %+v, %v", result, err)
	}
}
