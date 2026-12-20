//go:build windows

package workspaceprofile

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/windows"
)

const workspaceSearchSupported = true

type workspaceSearchWalk struct {
	plan   workspaceSearchPlan
	result WorkspaceSearchSource
	hits   []WorkspaceSearchHit
	dirs   []string
	root   *os.Root
	home   dirIdentity
}

func scanWorkspaceSearchMember(ctx context.Context, sensitive dirIdentity, plan workspaceSearchPlan) (WorkspaceSearchSource, []WorkspaceSearchHit) {
	before, err := browseDirIdentity(plan.member.Path)
	if err != nil {
		return workspaceSearchNewSource(plan.member, WorkspaceSearchSkipped, workspaceSearchDirectoryIssue(err)), nil
	}
	if overlap, err := dirsOverlap(sensitive, before); err != nil || overlap {
		return workspaceSearchNewSource(plan.member, WorkspaceSearchSkipped, WorkspaceSearchProtected), nil
	}
	root, err := os.OpenRoot(before.canonical)
	if err != nil {
		return workspaceSearchNewSource(plan.member, WorkspaceSearchSkipped, WorkspaceSearchOffline), nil
	}
	defer root.Close()
	info, err := root.Stat(".")
	if err != nil || !os.SameFile(info, before.info) {
		return workspaceSearchNewSource(plan.member, WorkspaceSearchSkipped, WorkspaceSearchChanged), nil
	}
	w := workspaceSearchWalk{
		plan: plan, result: workspaceSearchNewSource(plan.member, WorkspaceSearchSearched, ""),
		hits: make([]WorkspaceSearchHit, 0, min(32, plan.limit)), dirs: []string{""}, root: root, home: before,
	}
	for i := 0; i < len(w.dirs) && len(w.hits) < plan.limit && ctx.Err() == nil; i++ {
		if w.result.ExaminedEntries >= plan.budget.entries {
			w.partial(WorkspaceSearchScanLimit)
			break
		}
		w.visitDirectory(ctx, w.dirs[i])
		if w.result.State == WorkspaceSearchSkipped {
			break
		}
	}
	if ctx.Err() != nil {
		return w.result, nil // The public caller discards the entire canceled page.
	}
	after, err := browseDirIdentity(plan.member.Path)
	if err != nil || !os.SameFile(after.info, before.info) {
		w.result.State, w.result.Reason = WorkspaceSearchSkipped, WorkspaceSearchChanged
		return w.result, nil
	}
	if len(w.hits) == plan.limit {
		w.partial(WorkspaceSearchResultLimit)
	}
	return w.result, w.hits
}

func workspaceSearchDirectoryIssue(err error) WorkspaceSearchReason {
	if errors.Is(err, ErrBrowseProtected) {
		return WorkspaceSearchProtected
	}
	return WorkspaceSearchOffline
}

func (w *workspaceSearchWalk) partial(reason WorkspaceSearchReason) {
	w.result.State = WorkspaceSearchPartial
	switch reason {
	case WorkspaceSearchResultLimit:
		w.result.Reason = reason
	case WorkspaceSearchScanLimit:
		if w.result.Reason != WorkspaceSearchResultLimit {
			w.result.Reason = reason
		}
	default:
		if w.result.Reason == "" {
			w.result.Reason = reason
		}
	}
}

func verifyWorkspaceSearchDirectoryHandle(file *os.File, expected string) error {
	handle := windows.Handle(file.Fd())
	var meta windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &meta); err != nil {
		return ErrBrowseOffline
	}
	if meta.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 ||
		meta.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DEVICE|windows.FILE_ATTRIBUTE_OFFLINE) != 0 {
		return ErrBrowseProtected
	}
	var buf [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
	if err != nil || n == 0 || n >= uint32(len(buf)) {
		return ErrBrowseOffline
	}
	current := strings.TrimPrefix(windows.UTF16ToString(buf[:n]), `\\?\`)
	if !exactBrowsePath(expected, current) {
		return ErrBrowseProtected
	}
	return nil
}

func (w *workspaceSearchWalk) openDirectory(relative string) (*os.File, os.FileInfo, error) {
	expectedInfo, err := verifyBrowseDirectory(w.root, relative)
	if err != nil {
		return nil, nil, err
	}
	openPath := filepath.FromSlash(relative)
	if openPath == "" {
		openPath = "."
	}
	fd, err := w.root.Open(openPath)
	if err != nil {
		return nil, nil, ErrBrowseOffline
	}
	info, err := fd.Stat()
	if err != nil || !info.IsDir() || !os.SameFile(expectedInfo, info) {
		fd.Close()
		return nil, nil, ErrBrowseOffline
	}
	if err := verifyWorkspaceSearchDirectoryHandle(fd, filepath.Join(w.home.canonical, openPath)); err != nil {
		fd.Close()
		return nil, nil, err
	}
	return fd, info, nil
}

func (w *workspaceSearchWalk) visitDirectory(ctx context.Context, relative string) {
	w.result.ExaminedDirectories++
	dir, initial, err := w.openDirectory(relative)
	if err != nil {
		if relative == "" {
			w.result.State, w.result.Reason = WorkspaceSearchSkipped, workspaceSearchDirectoryIssue(err)
		} else if errors.Is(err, ErrBrowseProtected) {
			w.result.SkippedProtected++
		} else {
			w.result.SkippedUnreadable++
			w.partial(WorkspaceSearchUnreadable)
		}
		return
	}
	defer dir.Close()
	hitStart, queuedStart := len(w.hits), len(w.dirs)
	w.projectDirectoryPages(ctx, dir, relative)
	latest, err := verifyBrowseDirectory(w.root, relative)
	if err != nil || !os.SameFile(initial, latest) ||
		verifyWorkspaceSearchDirectoryHandle(dir, filepath.Join(w.home.canonical, filepath.FromSlash(relative))) != nil {
		w.hits = w.hits[:hitStart]
		w.dirs = w.dirs[:queuedStart]
		if relative == "" {
			w.result.State, w.result.Reason = WorkspaceSearchSkipped, WorkspaceSearchChanged
		} else {
			w.result.SkippedUnreadable++
			w.partial(WorkspaceSearchChanged)
		}
	}
}

func (w *workspaceSearchWalk) projectDirectoryPages(ctx context.Context, dir *os.File, relative string) {
	for len(w.hits) < w.plan.limit && ctx.Err() == nil {
		cap := min(workspaceSearchPageEntries, w.plan.budget.entries-w.result.ExaminedEntries)
		if cap <= 0 {
			w.partial(WorkspaceSearchScanLimit)
			return
		}
		page, err := dir.ReadDir(cap)
		if err != nil && !errors.Is(err, io.EOF) {
			w.result.SkippedUnreadable++
			w.partial(WorkspaceSearchUnreadable)
			return
		}
		for _, entry := range page {
			if len(w.hits) == w.plan.limit || ctx.Err() != nil {
				return
			}
			w.result.ExaminedEntries++
			w.projectEntry(ctx, relative, entry)
		}
		if len(page) == 0 || errors.Is(err, io.EOF) {
			return
		}
	}
}

func (w *workspaceSearchWalk) projectEntry(ctx context.Context, parent string, entry os.DirEntry) {
	n := entry.Name()
	if browseProtected(n) || !utf8.ValidString(n) || (entry.Type() != 0 && entry.Type() != os.ModeDir) {
		w.result.SkippedProtected++
		return
	}
	purpose := File
	if entry.IsDir() {
		purpose = Directory
	}
	if checked, code := FoldRelative(n, purpose); code != OK || checked != n || strings.Contains(n, "/") {
		w.result.SkippedProtected++
		return
	}
	rel := n
	if parent != "" {
		rel = parent + "/" + n
	}
	if len(rel) > workspaceSearchMaxPathBytes || strings.Count(rel, "/") >= workspaceSearchMaxDepth {
		w.partial(WorkspaceSearchScanLimit)
		return
	}
	if purpose == Directory {
		if len(w.dirs) >= w.plan.budget.directories {
			w.partial(WorkspaceSearchScanLimit)
		} else {
			w.dirs = append(w.dirs, rel)
		}
		return
	}
	if w.plan.request.Kind == WorkspaceSearchName && !w.plan.match(n) {
		return
	}
	w.projectFile(ctx, parent, rel)
}

// prepareSearchFile rejects non-regular files/links both on entry and using
// the actual opened handle. Callers verify it again before projecting a hit.
func (w *workspaceSearchWalk) prepareSearchFile(parent, relative string) (*os.File, os.FileInfo, string, error) {
	rel := filepath.FromSlash(relative)
	info, err := statMemberText(w.root, parent, rel)
	if err != nil {
		return nil, nil, "", err
	}
	if w.plan.request.Kind == WorkspaceSearchText {
		if info.Size() > workspaceSearchMaxFileBytes {
			return nil, nil, "", ErrMemberReadLimit
		}
		if info.Size() > int64(w.plan.budget.bytes-w.result.ScannedBytes) {
			return nil, nil, "", errWorkspaceSearchByteBudget
		}
	}
	f, err := w.root.Open(rel)
	if err != nil {
		return nil, nil, "", ErrBrowseOffline
	}
	absolute := filepath.Join(w.home.canonical, rel)
	if err := verifyMemberTextHandle(f, absolute, info); err != nil {
		f.Close()
		return nil, nil, "", err
	}
	return f, info, absolute, nil
}

var errWorkspaceSearchByteBudget = errors.New("workspace literal search byte budget")

func (w *workspaceSearchWalk) skipFile(err error) {
	switch {
	case errors.Is(err, ErrMemberReadLimit):
		w.result.SkippedOversize++
		w.partial(WorkspaceSearchScanLimit)
	case errors.Is(err, errWorkspaceSearchByteBudget):
		w.partial(WorkspaceSearchScanLimit)
	case errors.Is(err, ErrBrowseProtected), errors.Is(err, ErrMemberReadType):
		w.result.SkippedProtected++
	default:
		w.result.SkippedUnreadable++
		w.partial(WorkspaceSearchUnreadable)
	}
}

func (w *workspaceSearchWalk) projectFile(ctx context.Context, parent, relative string) {
	f, info, absolute, err := w.prepareSearchFile(parent, relative)
	if err != nil {
		w.skipFile(err)
		return
	}
	defer f.Close()
	var raw []byte
	if w.plan.request.Kind == WorkspaceSearchText {
		quota := min(int64(w.plan.budget.bytes-w.result.ScannedBytes), info.Size()+1)
		if info.Size() > 0 {
			raw, err = io.ReadAll(io.LimitReader(workspaceSearchCancelableReader{ctx, f}, quota))
			w.result.ScannedBytes += len(raw)
			if err != nil || int64(len(raw)) != info.Size() {
				w.skipFile(ErrMemberReadChanged)
				return
			}
		}
	}
	latest, err := statMemberText(w.root, parent, filepath.FromSlash(relative))
	if err != nil || !sameMemberTextFile(info, latest) || verifyMemberTextHandle(f, absolute, info) != nil {
		w.skipFile(ErrMemberReadChanged)
		return
	}
	if w.plan.request.Kind == WorkspaceSearchName {
		w.hits = append(w.hits, w.plan.hit(relative, 0))
		return
	}
	w.projectLines(ctx, relative, raw)
}

func (w *workspaceSearchWalk) projectLines(ctx context.Context, relative string, raw []byte) {
	raw = bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf})
	if !utf8.Valid(raw) || bytes.IndexFunc(raw, func(r rune) bool {
		return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t'
	}) >= 0 {
		w.result.SkippedNonText++
		return
	}
	for line := 1; len(raw) > 0 && len(w.hits) < w.plan.limit && ctx.Err() == nil; line++ {
		segment, tail, _ := bytes.Cut(raw, []byte{'\n'})
		raw = tail
		if w.plan.match(string(bytes.TrimSuffix(segment, []byte{'\r'}))) {
			w.hits = append(w.hits, w.plan.hit(relative, line))
		}
	}
}

type workspaceSearchCancelableReader struct {
	ctx    context.Context
	source io.Reader
}

func (r workspaceSearchCancelableReader) Read(out []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.source.Read(out)
}
