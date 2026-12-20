package workspaceprofile

import (
	"context"
	"reflect"
	"time"
)

type RepoOwnershipKind string

const (
	RepoOwnershipRepository RepoOwnershipKind = "repository"
	RepoOwnershipLinked     RepoOwnershipKind = "linked"
	RepoOwnershipOrdinary   RepoOwnershipKind = "ordinary"
	RepoOwnershipUnknown    RepoOwnershipKind = "unknown"
	RepoOwnershipOffline    RepoOwnershipKind = "offline"
)

type RepoOwnershipRow struct {
	RootID        string            `json:"rootId"`
	Alias         string            `json:"alias"`
	Primary       bool              `json:"primary"`
	Kind          RepoOwnershipKind `json:"kind"`
	Relation      string            `json:"relation,omitempty"`
	WorktreeGroup string            `json:"worktreeGroup,omitempty"`
}

type RepoOwnershipReply struct {
	WorkspaceID string             `json:"workspaceId"`
	Revision    int                `json:"revision"`
	Rows        []RepoOwnershipRow `json:"rows"`
}

func repoOwnershipOpaque(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func (s Store) repoOwnershipProfile(workspaceID string, revision int) (Profile, error) {
	profiles, err := s.List()
	if err != nil {
		return Profile{}, ErrUnavailable
	}
	for _, p := range profiles {
		if p.ID == workspaceID && p.Revision == revision {
			for _, root := range p.Roots {
				if !repoOwnershipOpaque(root.ID) || len(root.Alias) > 160 || !ValidAlias(root.Alias) {
					return Profile{}, ErrUnavailable
				}
			}
			return p, nil
		}
	}
	return Profile{}, ErrConflict
}

// InspectRepoOwnership returns local topology only. Current is an authority
// callback supplied by the native host, NOT a renderer argument, gesture
// claim or configuration grant. No watcher, timer-driven scan or execution.
func (s Store) InspectRepoOwnership(ctx context.Context, workspaceID string, revision int, current func(Profile) bool) (RepoOwnershipReply, error) {
	if ctx == nil || current == nil || !repoOwnershipOpaque(workspaceID) || revision <= 0 {
		return RepoOwnershipReply{}, ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return RepoOwnershipReply{}, ErrUnavailable
	}
	profile, err := s.repoOwnershipProfile(workspaceID, revision)
	if err != nil {
		return RepoOwnershipReply{}, err
	}
	if !current(profile) || ctx.Err() != nil {
		return RepoOwnershipReply{}, ErrUnavailable
	}
	rows, err := inspectLocalRepoOwnership(ctx, profile, s.Root)
	if err != nil {
		return RepoOwnershipReply{}, err
	}
	latest, err := s.repoOwnershipProfile(workspaceID, revision)
	if err != nil || !reflect.DeepEqual(profile, latest) {
		return RepoOwnershipReply{}, ErrConflict
	}
	if !current(latest) || ctx.Err() != nil {
		return RepoOwnershipReply{}, ErrUnavailable
	}
	return RepoOwnershipReply{WorkspaceID: profile.ID, Revision: profile.Revision, Rows: rows}, nil
}
