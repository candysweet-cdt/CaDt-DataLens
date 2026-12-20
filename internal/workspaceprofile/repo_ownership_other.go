//go:build !windows

package workspaceprofile

import "context"

// No platform fallback with weaker file/reparse identity.
func inspectLocalRepoOwnership(context.Context, Profile, string) ([]RepoOwnershipRow, error) {
	return nil, ErrUnavailable
}
