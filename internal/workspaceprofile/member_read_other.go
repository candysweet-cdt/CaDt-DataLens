//go:build !windows

package workspaceprofile

import "context"

// ReadMemberText fails closed until the platform has a validated confined
// reader; callers must not fall back to opening the underlying filesystem path.
func (s Store) ReadMemberText(context.Context, Reference, int, int) (MemberText, error) {
	return MemberText{}, ErrMemberReadUnavailable
}
