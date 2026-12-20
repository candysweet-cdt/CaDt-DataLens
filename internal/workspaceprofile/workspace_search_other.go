//go:build !windows

package workspaceprofile

import "context"

const workspaceSearchSupported = false

// The Windows handle proof is mandatory. Do not route this through the old
// arbitrary-path search or silently fall back to a differently scoped walk.
func scanWorkspaceSearchMember(_ context.Context, _ dirIdentity, plan workspaceSearchPlan) (WorkspaceSearchSource, []WorkspaceSearchHit) {
	return workspaceSearchNewSource(plan.member, WorkspaceSearchSkipped, WorkspaceSearchProtected), nil
}
