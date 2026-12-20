// workspace_search.go implements bounded, on-demand human search over saved
// local member identities. It is not a tool grant or a file-open capability.
package workspaceprofile

import (
	"context"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	workspaceSearchMaxResults        = 400
	workspaceSearchMaxPathBytes      = 2048
	workspaceSearchMaxDepth          = 32
	workspaceSearchPageEntries       = 32
	workspaceSearchMaxFileBytes      = 96 << 10
	workspaceSearchTotalEntries      = 8192
	workspaceSearchTotalDirectories  = 512
	workspaceSearchTotalBytes        = 16 << 20
	workspaceSearchMemberEntries     = 4096
	workspaceSearchMemberDirectories = 256
	workspaceSearchMemberBytes       = 2 << 20
)

var ErrWorkspaceSearchUnsupported = errors.New("当前平台暂不支持安全的多根工作区搜索")

type WorkspaceSearchScope string

const (
	WorkspaceSearchMajor  WorkspaceSearchScope = "major"
	WorkspaceSearchMember WorkspaceSearchScope = "member"
	WorkspaceSearchAll    WorkspaceSearchScope = "all"
)

type WorkspaceSearchKind string

const (
	WorkspaceSearchName WorkspaceSearchKind = "name"
	WorkspaceSearchText WorkspaceSearchKind = "text"
)

type WorkspaceSearchRequest struct {
	WorkspaceID   string               `json:"workspaceId"`
	Revision      int                  `json:"revision"`
	Scope         WorkspaceSearchScope `json:"scope"`
	RootID        string               `json:"rootId,omitempty"`
	Kind          WorkspaceSearchKind  `json:"kind"`
	Query         string               `json:"query"`
	CaseSensitive bool                 `json:"caseSensitive"`
	Limit         int                  `json:"limit,omitempty"`
}

type WorkspaceSearchHit struct {
	Reference
	DisplayPath string `json:"displayPath"`
	Line        int    `json:"line,omitempty"` // 1-based; zero means a filename match.
}

type WorkspaceSearchSourceState string

const (
	WorkspaceSearchSearched WorkspaceSearchSourceState = "searched"
	WorkspaceSearchPartial  WorkspaceSearchSourceState = "partial"
	WorkspaceSearchSkipped  WorkspaceSearchSourceState = "skipped"
)

type WorkspaceSearchReason string

const (
	WorkspaceSearchResultLimit WorkspaceSearchReason = "result-limit"
	WorkspaceSearchScanLimit   WorkspaceSearchReason = "scan-limit"
	WorkspaceSearchOffline     WorkspaceSearchReason = "offline"
	WorkspaceSearchProtected   WorkspaceSearchReason = "protected"
	WorkspaceSearchChanged     WorkspaceSearchReason = "changed"
	WorkspaceSearchUnreadable  WorkspaceSearchReason = "unreadable"
)

type WorkspaceSearchSource struct {
	RootID              string                     `json:"rootId"`
	Alias               string                     `json:"alias"`
	State               WorkspaceSearchSourceState `json:"state"`
	Reason              WorkspaceSearchReason      `json:"reason,omitempty"`
	ExaminedEntries     int                        `json:"examinedEntries"`
	ExaminedDirectories int                        `json:"examinedDirectories"`
	ScannedBytes        int                        `json:"scannedBytes"`
	SkippedProtected    int                        `json:"skippedProtected"`
	SkippedUnreadable   int                        `json:"skippedUnreadable"`
	SkippedNonText      int                        `json:"skippedNonText"`
	SkippedOversize     int                        `json:"skippedOversize"`
}

type WorkspaceSearchReply struct {
	WorkspaceID  string                  `json:"workspaceId"`
	Revision     int                     `json:"revision"`
	Limit        int                     `json:"limit"`
	Results      []WorkspaceSearchHit    `json:"results"`
	Sources      []WorkspaceSearchSource `json:"sources"`
	ReachedLimit bool                    `json:"reachedLimit"`
}

type workspaceSearchBudget struct {
	entries, directories, bytes int
}

type workspaceSearchPlan struct {
	request WorkspaceSearchRequest
	member  Member
	needle  string
	limit   int
	budget  workspaceSearchBudget
}

func workspaceSearchBudgetFor(n int) workspaceSearchBudget {
	return workspaceSearchBudget{
		entries:     min(workspaceSearchMemberEntries, workspaceSearchTotalEntries/n),
		directories: min(workspaceSearchMemberDirectories, workspaceSearchTotalDirectories/n),
		bytes:       min(workspaceSearchMemberBytes, workspaceSearchTotalBytes/n),
	}
}

func normalizeWorkspaceSearch(q WorkspaceSearchRequest) (WorkspaceSearchRequest, error) {
	if q.WorkspaceID == "" || len(q.WorkspaceID) > 128 || q.Revision <= 0 ||
		q.Query == "" || len(q.Query) > 512 || !utf8.ValidString(q.Query) ||
		strings.IndexFunc(q.Query, unicode.IsControl) >= 0 ||
		(q.Kind != WorkspaceSearchName && q.Kind != WorkspaceSearchText) {
		return WorkspaceSearchRequest{}, ErrInvalid
	}
	if q.Scope == "" {
		q.Scope = WorkspaceSearchMajor
	}
	switch q.Scope {
	case WorkspaceSearchMajor, WorkspaceSearchAll:
		if q.RootID != "" {
			return WorkspaceSearchRequest{}, ErrInvalid
		}
	case WorkspaceSearchMember:
		if q.RootID == "" || len(q.RootID) > 128 {
			return WorkspaceSearchRequest{}, ErrInvalid
		}
	default:
		return WorkspaceSearchRequest{}, ErrInvalid
	}
	if q.Limit <= 0 {
		q.Limit = workspaceSearchMaxResults
	}
	q.Limit = min(q.Limit, workspaceSearchMaxResults)
	return q, nil
}

func (s Store) workspaceSearchProfile(q WorkspaceSearchRequest) (Profile, error) {
	list, err := s.List()
	if err != nil {
		return Profile{}, ErrUnavailable // Do not leak the native app-data path.
	}
	for _, p := range list {
		if p.ID == q.WorkspaceID && p.Revision == q.Revision {
			return p, nil
		}
	}
	return Profile{}, ErrConflict
}

func workspaceSearchMembers(p Profile, q WorkspaceSearchRequest) ([]Member, error) {
	major, ok := member(p, p.Major)
	if !ok {
		return nil, ErrConflict
	}
	sources := []Member{major}
	if q.Scope == WorkspaceSearchMember {
		selected, ok := member(p, q.RootID)
		if !ok {
			return nil, ErrConflict
		}
		sources[0] = selected
	} else if q.Scope == WorkspaceSearchAll {
		for _, source := range p.Roots {
			if source.ID != p.Major {
				sources = append(sources, source)
			}
		}
	}
	for _, source := range sources {
		if len(source.ID) > 128 || len(source.Alias) > 256 || !ValidAlias(source.Alias) {
			return nil, ErrUnavailable
		}
	}
	return sources, nil
}

// FindWorkspaceLiteral runs the explicit local search entry, not the AI
// path resolver. Coverage and skipped sources are always returned in display
// order. Starting a new query is the only way to read again: no cached cursors,
// jobs or retained project contents survive this call.
func (s Store) FindWorkspaceLiteral(ctx context.Context, q WorkspaceSearchRequest) (WorkspaceSearchReply, error) {
	if ctx == nil {
		return WorkspaceSearchReply{}, ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return WorkspaceSearchReply{}, err
	}
	q, err := normalizeWorkspaceSearch(q)
	if err != nil {
		return WorkspaceSearchReply{}, err
	}
	if !workspaceSearchSupported {
		return WorkspaceSearchReply{}, ErrWorkspaceSearchUnsupported
	}
	profile, err := s.workspaceSearchProfile(q)
	if err != nil {
		return WorkspaceSearchReply{}, err
	}
	members, err := workspaceSearchMembers(profile, q)
	if err != nil {
		return WorkspaceSearchReply{}, err
	}
	sensitive, err := inspectDir(s.Root)
	if err != nil {
		return WorkspaceSearchReply{}, ErrBrowseOffline
	}
	reply := WorkspaceSearchReply{WorkspaceID: q.WorkspaceID, Revision: q.Revision, Limit: q.Limit,
		Results: make([]WorkspaceSearchHit, 0, min(32, q.Limit)), Sources: make([]WorkspaceSearchSource, 0, len(members))}
	budget := workspaceSearchBudgetFor(len(members))
	needle := q.Query
	if !q.CaseSensitive {
		needle = strings.ToLower(needle)
	}
	for _, m := range members {
		if err := ctx.Err(); err != nil {
			return WorkspaceSearchReply{}, err
		}
		if len(reply.Results) == q.Limit {
			reply.Sources = append(reply.Sources, workspaceSearchNewSource(m, WorkspaceSearchSkipped, WorkspaceSearchResultLimit))
			continue
		}
		part, hits := scanWorkspaceSearchMember(ctx, sensitive, workspaceSearchPlan{q, m, needle, q.Limit - len(reply.Results), budget})
		reply.Sources = append(reply.Sources, part)
		reply.Results = append(reply.Results, hits...)
	}
	if err := ctx.Err(); err != nil {
		return WorkspaceSearchReply{}, err
	}
	reply.ReachedLimit = len(reply.Results) == q.Limit
	// A user may remove a member or otherwise change the profile during IO.
	// Do not return any result from an old revision, even if the file survived.
	latest, err := s.workspaceSearchProfile(q)
	if err != nil {
		return WorkspaceSearchReply{}, err
	}
	if !sameWorkspaceSearchProfile(profile, latest) {
		return WorkspaceSearchReply{}, ErrConflict
	}
	if err := ctx.Err(); err != nil {
		return WorkspaceSearchReply{}, err
	}
	return reply, nil
}

func sameWorkspaceSearchProfile(a, b Profile) bool {
	if a.ID != b.ID || a.Major != b.Major || a.Revision != b.Revision || len(a.Roots) != len(b.Roots) {
		return false
	}
	for i, m := range a.Roots {
		if m != b.Roots[i] {
			return false
		}
	}
	return true
}

func workspaceSearchNewSource(member Member, state WorkspaceSearchSourceState, reason WorkspaceSearchReason) WorkspaceSearchSource {
	return WorkspaceSearchSource{RootID: member.ID, Alias: member.Alias, State: state, Reason: reason}
}

func (plan workspaceSearchPlan) match(text string) bool {
	if !plan.request.CaseSensitive {
		text = strings.ToLower(text)
	}
	return strings.Contains(text, plan.needle)
}

func (plan workspaceSearchPlan) hit(rel string, line int) WorkspaceSearchHit {
	return WorkspaceSearchHit{Reference: Reference{WorkspaceID: plan.request.WorkspaceID, RootID: plan.member.ID, RelativePath: rel},
		DisplayPath: plan.member.Alias + "::" + rel, Line: line}
}
