package workspaceprofile

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspaceMemberWatchAdmission(t *testing.T) {
	s, p := browseFixture(t)
	major, member := p.Roots[0], p.Roots[1]
	request := func(root Member, rel, token string) WatchRequest {
		return WatchRequest{Ref: Reference{p.ID, root.ID, rel}, Revision: p.Revision, Token: token}
	}
	top := request(member, "", "visible-root")
	src := request(member, "src", "visible-src")
	requests := []WatchRequest{
		top, src, request(major, "src", "major-not-secondary"),
		request(member, ".git", "protected"), request(member, ".cadt", "protected-2"),
		request(member, "src/config.json", "not-dir"), request(member, "src/..", "not-canonical"),
		request(member, "src", "bad\nstring"),
	}
	got := s.PrepareMemberWatches(requests)
	if len(got) != 2 || got[0].Token != top.Token || got[1].Token != src.Token ||
		!exactBrowsePath(got[0].Directory, member.Path) ||
		!exactBrowsePath(got[1].Directory, filepath.Join(member.Path, "src")) {
		t.Fatalf("mismatch: %+v", got)
	}
	wrong := src
	wrong.Revision++
	if len(s.PrepareMemberWatches([]WatchRequest{top, wrong})) != 0 {
		t.Fatal("inconsistent profile revision was accepted")
	}
	if len(s.PrepareMemberWatches(make([]WatchRequest, maxMemberWatchBranches+1))) != 0 {
		t.Fatal("over quota was accepted")
	}
	rev, _, err := s.Save(editRequest(p, "revoked", major))
	if err != nil {
		t.Fatal(err)
	}
	future := src
	future.Revision = rev.Revision
	for _, item := range []WatchRequest{src, future} {
		if len(s.PrepareMemberWatches([]WatchRequest{item})) != 0 {
			t.Fatal("removed folder still registered")
		}
	}
}

func TestWorkspaceProfileDirectoryIdentityUsesOriginalHandle(t *testing.T) {
	parent := t.TempDir()
	stable := addDir(t, parent, "path")
	before, err := inspectDir(stable)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(stable, filepath.Join(parent, "different-name")); err != nil {
		t.Fatal(err)
	}
	addDir(t, parent, "path")
	after, err := inspectDir(stable)
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(before.info, after.info) {
		t.Fatal("path replaced but captured identities match")
	}
}
