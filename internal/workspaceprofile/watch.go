package workspaceprofile

import (
	"os"
	"path/filepath"
	"strings"
)

const maxMemberWatchBranches = 12

type WatchRequest struct {
	Ref      Reference `json:"ref"`
	Revision int       `json:"revision"`
	Token    string    `json:"token"`
}

type WatchTarget struct {
	Directory string
	Identity  os.FileInfo
	Token     string
}

// PrepareMemberWatches admits only visible secondary directories from one
// current saved profile. Old or partial requests never fall back to a plain
// watch path. No open handle escapes this call; the watcher rechecks the
// captured directory identity on the native handle it actually uses.
func (s Store) PrepareMemberWatches(requests []WatchRequest) []WatchTarget {
	if len(requests) == 0 || len(requests) > maxMemberWatchBranches {
		return []WatchTarget{}
	}
	accepted := make([]WatchTarget, 0, len(requests))
	ownerProfile, revision := requests[0].Ref.WorkspaceID, requests[0].Revision
	for _, r := range requests {
		if r.Ref.WorkspaceID != ownerProfile || r.Revision != revision {
			return accepted
		}
	}
	profiles, err := s.List()
	if err != nil {
		return accepted
	}
	var owner *Profile
	for i := range profiles {
		if profiles[i].ID == ownerProfile && profiles[i].Revision == revision {
			owner = &profiles[i]
			break
		}
	}
	if owner == nil || len(owner.Roots) < 2 {
		return accepted
	}
	storeDir, err := inspectDir(s.Root)
	if err != nil {
		return accepted
	}
	checkedRoots := make(map[string]dirIdentity)
	for _, req := range requests {
		ref := req.Ref
		if ref.RootID == owner.Major || len(ref.RelativePath) >= browseMaxPath || !validWatchToken(req.Token) {
			continue
		}
		rel, code := FoldRelative(ref.RelativePath, Directory)
		if code != OK || rel != ref.RelativePath || strings.Count(rel, "/") >= browseMaxDepth {
			continue
		}
		target, code := ResolveReference(*owner, ref, Directory)
		if code != OK {
			continue
		}
		before, ok := checkedRoots[ref.RootID]
		if !ok {
			before, err = browseDirIdentity(target.ActualRoot)
			if err != nil {
				continue
			}
			if overlaps, err := dirsOverlap(storeDir, before); err != nil || overlaps {
				continue
			}
			checkedRoots[ref.RootID] = before
		}
		item, err := prepareMemberWatchDirectory(before, rel)
		if err != nil {
			continue
		}
		accepted = append(accepted, WatchTarget{Directory: item.canonical, Identity: item.info, Token: req.Token})
	}
	return accepted
}

func validWatchToken(s string) bool {
	if len(s) == 0 || len(s) > 120 {
		return false
	}
	for _, c := range s {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' {
			continue
		}
		return false
	}
	return true
}

func prepareMemberWatchDirectory(before dirIdentity, rel string) (dirIdentity, error) {
	root, err := os.OpenRoot(before.canonical)
	if err != nil {
		return dirIdentity{}, ErrBrowseOffline
	}
	defer root.Close()
	rootInfo, err := root.Stat(".")
	if err != nil || !os.SameFile(before.info, rootInfo) {
		return dirIdentity{}, ErrBrowseOffline
	}
	child, err := verifyBrowseDirectory(root, rel)
	if err != nil {
		return dirIdentity{}, err
	}
	item, err := browseDirIdentity(filepath.Join(before.canonical, filepath.FromSlash(rel)))
	if err != nil || !os.SameFile(child, item.info) {
		return dirIdentity{}, ErrBrowseOffline
	}
	after, err := browseDirIdentity(before.canonical)
	if err != nil || !os.SameFile(before.info, after.info) {
		return dirIdentity{}, ErrBrowseOffline
	}
	return item, nil
}
