//go:build windows

package workspaceprofile

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/windows"
)

const (
	ownershipMaxDepth   = 64
	ownershipMaxPointer = 4096
)

type ownerMarker struct {
	kind              RepoOwnershipKind
	member, top, meta dirIdentity
	pending           string // normalized pointer, never opened without an approved anchor
}

func ownerFixedPath(path string) bool {
	vol := filepath.VolumeName(path)
	if len(vol) != 2 || !filepath.IsAbs(path) || strings.HasPrefix(filepath.ToSlash(path), "//") ||
		len(path) > browseMaxPath || strings.Count(filepath.ToSlash(path), "/") > ownershipMaxDepth {
		return false
	}
	for _, part := range strings.Split(strings.TrimPrefix(filepath.FromSlash(path), vol), "\\") {
		if part == "" {
			continue
		}
		if part == "." || part == ".." || strings.TrimRight(part, ". ") != part || strings.ContainsAny(part, ":*?\"<>|") || strings.IndexFunc(part, unicode.IsControl) >= 0 {
			return false
		}
	}
	p, err := windows.UTF16PtrFromString(vol + "\\")
	return err == nil && windows.GetDriveType(p) == windows.DRIVE_FIXED
}

func ownerPlain(fi os.FileInfo, wantDir bool) bool {
	if fi == nil || (wantDir && fi.Mode().Type() != os.ModeDir) || (!wantDir && !fi.Mode().IsRegular()) {
		return false
	}
	d, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	return ok && d.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_OFFLINE|windows.FILE_ATTRIBUTE_DEVICE) == 0
}

func ownerDir(ctx context.Context, path string, member bool) (dirIdentity, error) {
	if !ownerFixedPath(path) {
		return dirIdentity{}, ErrBrowseProtected
	}
	path = filepath.Clean(path)
	base := filepath.VolumeName(path) + string(filepath.Separator)
	cur := base
	for _, component := range strings.Split(strings.TrimPrefix(path, base), string(filepath.Separator)) {
		if ctx.Err() != nil {
			return dirIdentity{}, ErrUnavailable
		}
		if component == "" {
			continue
		}
		if member && browseProtected(component) {
			return dirIdentity{}, ErrBrowseProtected
		}
		cur = filepath.Join(cur, component)
		fi, err := os.Lstat(cur)
		if err != nil {
			return dirIdentity{}, err
		}
		if !ownerPlain(fi, true) {
			return dirIdentity{}, ErrBrowseProtected
		}
	}
	d, err := inspectDir(path)
	if err != nil {
		return dirIdentity{}, err
	}
	if !ownerPlain(d.info, true) || !exactBrowsePath(d.canonical, path) {
		return dirIdentity{}, ErrBrowseProtected
	}
	return d, nil
}

func ownerSame(a, b dirIdentity) bool {
	return a.info != nil && b.info != nil && exactBrowsePath(a.canonical, b.canonical) && os.SameFile(a.info, b.info)
}

// Used to limit scope and describe ancestry, never as an identity proof.
func ownerUnder(path, root string) bool {
	a, b := strings.ToLower(filepath.ToSlash(filepath.Clean(path))), strings.ToLower(filepath.ToSlash(filepath.Clean(root)))
	return a == b || strings.HasPrefix(a, strings.TrimRight(b, "/")+"/")
}

// ownerExactScope compares handle-derived paths. On a case-sensitive NTFS
// directory a case-folded spelling can denote some other physical object.
func ownerExactScope(path, root string) bool {
	a, b := filepath.ToSlash(filepath.Clean(path)), filepath.ToSlash(filepath.Clean(root))
	return a == b || strings.HasPrefix(a, strings.TrimRight(b, "/")+"/")
}

func ownerRootIdentity(r *os.Root, expected string) (dirIdentity, error) {
	f, err := r.Open(".")
	if err != nil {
		return dirIdentity{}, ErrBrowseProtected
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !ownerPlain(fi, true) {
		return dirIdentity{}, ErrBrowseProtected
	}
	var raw [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(windows.Handle(f.Fd()), &raw[0], uint32(len(raw)), 0)
	if err != nil || n == 0 || n >= uint32(len(raw)) {
		return dirIdentity{}, ErrBrowseProtected
	}
	real := strings.TrimPrefix(windows.UTF16ToString(raw[:n]), "\\\\?\\")
	if filepath.Clean(real) != filepath.Clean(expected) {
		return dirIdentity{}, ErrBrowseProtected
	}
	return dirIdentity{path: expected, canonical: real, info: fi}, nil
}

func ownerPinned(d dirIdentity) (*os.Root, error) {
	r, err := os.OpenRoot(d.canonical)
	if err != nil {
		return nil, ErrBrowseProtected
	}
	now, err := ownerRootIdentity(r, d.canonical)
	if err != nil || !ownerSame(d, now) {
		r.Close()
		return nil, ErrConflict
	}
	return r, nil
}

// The name is one path component verified within an already pinned allowed
// directory. Follow no recognized reparse point, and recheck the physical
// handle before any metadata probe.
func ownerChild(ctx context.Context, r *os.Root, parent dirIdentity, name string) (*os.Root, dirIdentity, error) {
	if ctx.Err() != nil || name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\:") {
		return nil, dirIdentity{}, ErrBrowseProtected
	}
	at, err := r.Lstat(name)
	if err != nil || !ownerPlain(at, true) {
		return nil, dirIdentity{}, ErrBrowseProtected
	}
	sub, err := r.OpenRoot(name)
	if err != nil {
		return nil, dirIdentity{}, ErrBrowseProtected
	}
	identity, err := ownerRootIdentity(sub, filepath.Join(parent.canonical, name))
	if err != nil || !os.SameFile(at, identity.info) {
		sub.Close()
		return nil, dirIdentity{}, ErrConflict
	}
	return sub, identity, nil
}

// Opening an allowed descendant uses only handle-relative children. A
// lexical boundary is used solely to refuse paths, not to authorize the I/O.
func ownerScopedRoot(ctx context.Context, anchor dirIdentity, target string) (*os.Root, dirIdentity, error) {
	if ctx.Err() != nil || anchor.info == nil || !ownerExactScope(target, anchor.canonical) {
		return nil, dirIdentity{}, ErrBrowseProtected
	}
	rel, err := filepath.Rel(anchor.canonical, target)
	if err != nil {
		return nil, dirIdentity{}, ErrBrowseProtected
	}
	current, err := ownerPinned(anchor)
	if err != nil {
		return nil, dirIdentity{}, err
	}
	identity := anchor
	if rel == "." {
		return current, identity, nil
	}
	for _, name := range strings.Split(rel, string(filepath.Separator)) {
		next, child, e := ownerChild(ctx, current, identity, name)
		current.Close()
		if e != nil {
			return nil, dirIdentity{}, e
		}
		current, identity = next, child
	}
	return current, identity, nil
}

// Only read the small administrative pointer files created by linked Git
// worktrees. Inspect HEAD with Lstat only; no branch, object or config read.
func ownerPointer(ctx context.Context, r *os.Root, d dirIdentity, file string) (string, bool) {
	if ctx.Err() != nil {
		return "", false
	}
	prior, err := r.Lstat(file)
	if err != nil || !ownerPlain(prior, false) || prior.Size() <= 0 || prior.Size() > ownershipMaxPointer {
		return "", false
	}
	f, err := r.Open(file)
	if err != nil {
		return "", false
	}
	defer f.Close()
	where := filepath.Join(d.canonical, file)
	if verifyMemberTextHandle(f, where, prior) != nil {
		return "", false
	}
	raw, err := io.ReadAll(io.LimitReader(f, ownershipMaxPointer+1))
	if err != nil || int64(len(raw)) != prior.Size() || verifyMemberTextHandle(f, where, prior) != nil || ctx.Err() != nil {
		return "", false
	}
	after, err := r.Lstat(file)
	if err != nil || !ownerPlain(after, false) || !sameMemberTextFile(prior, after) {
		return "", false
	}
	line := strings.TrimSuffix(strings.TrimSuffix(string(raw), "\n"), "\r")
	if line == "" || !utf8.ValidString(line) || strings.IndexFunc(line, unicode.IsControl) >= 0 {
		return "", false
	}
	return line, true
}

func ownerResolvePointer(base, raw string) (string, bool) {
	raw = filepath.FromSlash(raw)
	if raw == "" || strings.HasPrefix(raw, "\\") && !filepath.IsAbs(raw) || strings.HasPrefix(raw, "\\\\") {
		return "", false
	}
	if vol := filepath.VolumeName(raw); vol != "" && !filepath.IsAbs(raw) {
		return "", false
	}
	for _, part := range strings.Split(strings.TrimPrefix(raw, filepath.VolumeName(raw)), "\\") {
		if strings.ContainsAny(part, ":*?\"<>|") {
			return "", false
		}
	}
	if !filepath.IsAbs(raw) {
		raw = filepath.Join(base, raw)
	}
	p := filepath.Clean(raw)
	// A volume check must not touch a supplied UNC or mapped-drive target.
	// Only the configured/anchored identities are queried later.
	return p, filepath.IsAbs(p) && len(filepath.VolumeName(p)) == 2
}

func ownerLayout(r *os.Root, linked bool) bool {
	plainDir := func(name string) bool {
		fi, err := r.Lstat(name)
		return err == nil && ownerPlain(fi, true)
	}
	head, err := r.Lstat("HEAD")
	// We do not inspect branch/OID bytes. Presence of a plausible ordinary
	// HEAD and standard object/ref directions is topology, not valid history.
	if err != nil || !ownerPlain(head, false) || head.Size() < 16 || head.Size() > ownershipMaxPointer {
		return false
	}
	if linked {
		return true
	}
	return plainDir("objects") && (plainDir("refs") || plainDir("reftable"))
}

type ownerMarkerRead func(*os.Root, dirIdentity) (os.FileInfo, error)

func readPinnedOwnerMarker(r *os.Root, _ dirIdentity) (os.FileInfo, error) { return r.Lstat(".git") }

func ownerReadMarker(ctx context.Context, member dirIdentity, allowed []dirIdentity, read ownerMarkerRead) ownerMarker {
	out := ownerMarker{kind: RepoOwnershipUnknown, member: member}
	for p, step := member.canonical, 0; step < ownershipMaxDepth; p, step = filepath.Dir(p), step+1 {
		if ctx.Err() != nil {
			return out
		}
		var selected dirIdentity
		for _, a := range allowed {
			if ownerExactScope(p, a.canonical) && len(a.canonical) > len(selected.canonical) {
				selected = a
			}
		}
		if selected.info == nil {
			// This bound is checked before any probe of a parent Git marker.
			out.kind = RepoOwnershipOrdinary
			return out
		}
		r, top, err := ownerScopedRoot(ctx, selected, p)
		if err != nil {
			return out
		}
		meta, err := read(r, top)
		if errors.Is(err, os.ErrNotExist) {
			r.Close()
			if filepath.Dir(p) == p {
				out.kind = RepoOwnershipOrdinary
				return out
			}
			continue
		}
		if err != nil || !ownerPlain(meta, true) && !ownerPlain(meta, false) {
			r.Close()
			return out // nearest but unsafe marker never falls back to a parent repo
		}
		out.top = top
		if meta.IsDir() {
			m, d, err := ownerChild(ctx, r, top, ".git")
			if err == nil {
				if ownerLayout(m, false) {
					out.kind, out.meta = RepoOwnershipRepository, d
				}
				m.Close()
			}
			r.Close()
			return out
		}
		line, ok := ownerPointer(ctx, r, top, ".git")
		r.Close()
		if !ok || !strings.HasPrefix(line, "gitdir: ") {
			return out
		}
		pointer, ok := ownerResolvePointer(top.canonical, strings.TrimPrefix(line, "gitdir: "))
		if ok {
			out.pending = pointer
		}
		return out
	}
	return out
}

func ownerJoinLinked(ctx context.Context, mark ownerMarker, anchors []ownerMarker) ownerMarker {
	if mark.pending == "" || mark.top.info == nil || ctx.Err() != nil {
		return mark
	}
	for _, a := range anchors {
		worktrees := filepath.Join(a.meta.canonical, "worktrees")
		if a.kind != RepoOwnershipRepository || filepath.Clean(filepath.Dir(mark.pending)) != worktrees {
			continue // do not stat/open a gitdir outside an already proved anchor
		}
		if ownerSame(mark.top, a.top) {
			return mark
		}
		root, g, err := ownerScopedRoot(ctx, a.meta, mark.pending)
		if err != nil {
			return mark
		}
		defer root.Close()
		if !ownerLayout(root, true) {
			return mark
		}
		commonLink, ok := ownerPointer(ctx, root, g, "commondir")
		if !ok {
			return mark
		}
		common, ok := ownerResolvePointer(g.canonical, commonLink)
		if !ok || common != a.meta.canonical {
			return mark // never open an untrusted commondir
		}
		back, ok := ownerPointer(ctx, root, g, "gitdir")
		if !ok {
			return mark
		}
		backPath, ok := ownerResolvePointer(g.canonical, back)
		if !ok || backPath != filepath.Join(mark.top.canonical, ".git") {
			return mark
		}
		mark.kind, mark.meta = RepoOwnershipLinked, g
		return mark
	}
	return mark
}

func inspectLocalRepoOwnership(ctx context.Context, p Profile, privatePath string) ([]RepoOwnershipRow, error) {
	protected, err := ownerDir(ctx, privatePath, false)
	if err != nil {
		return nil, ErrUnavailable
	}
	scan := func() ([]ownerMarker, error) {
		out := make([]ownerMarker, len(p.Roots))
		var allowed []dirIdentity
		for i, r := range p.Roots {
			if ctx.Err() != nil {
				return nil, ErrUnavailable
			}
			row := ownerMarker{kind: RepoOwnershipUnknown}
			if !ownerUnder(r.Path, protected.canonical) && !ownerUnder(protected.canonical, r.Path) {
				member, err := ownerDir(ctx, r.Path, true)
				switch {
				case errors.Is(err, os.ErrNotExist):
					row.kind = RepoOwnershipOffline
				case err == nil:
					row.member = member
					allowed = append(allowed, member)
				}
			}
			out[i] = row
		}
		var anchors []ownerMarker
		for i, row := range out {
			if row.member.info != nil {
				row = ownerReadMarker(ctx, row.member, allowed, readPinnedOwnerMarker)
				out[i] = row
			}
			if row.kind == RepoOwnershipRepository {
				anchors = append(anchors, row)
			}
		}
		for i, row := range out {
			out[i] = ownerJoinLinked(ctx, row, anchors)
		}
		if ctx.Err() != nil {
			return nil, ErrUnavailable
		}
		return out, nil
	}
	before, err := scan()
	if err != nil {
		return nil, err
	}
	after, err := scan()
	if err != nil {
		return nil, err
	}
	privateNow, err := ownerDir(ctx, privatePath, false)
	if err != nil || !ownerSame(protected, privateNow) {
		return nil, ErrConflict
	}
	for i, a := range before {
		b := after[i]
		sameIfSet := func(x, y dirIdentity) bool { return x.info == nil && y.info == nil || ownerSame(x, y) }
		if a.kind != b.kind || !sameIfSet(a.member, b.member) || !sameIfSet(a.top, b.top) ||
			!sameIfSet(a.meta, b.meta) || a.pending != b.pending {
			return nil, ErrConflict
		}
	}
	rows := make([]RepoOwnershipRow, len(after))
	for i, a := range after {
		if ctx.Err() != nil {
			return nil, ErrUnavailable
		}
		m := p.Roots[i]
		row := RepoOwnershipRow{RootID: m.ID, Alias: m.Alias, Primary: m.ID == p.Major, Kind: a.kind}
		if a.kind == RepoOwnershipRepository || a.kind == RepoOwnershipLinked {
			for j := 0; j < i; j++ {
				if ownerSame(a.top, after[j].top) && ownerSame(a.meta, after[j].meta) {
					row.WorktreeGroup = rows[j].WorktreeGroup
					break
				}
			}
			if row.WorktreeGroup == "" {
				row.WorktreeGroup = mint("worktree-")
			}
			row.Relation = "root"
			if !ownerSame(a.member, a.top) {
				row.Relation = "within"
			}
			if a.kind == RepoOwnershipRepository {
				for _, b := range after {
					if b.kind == RepoOwnershipRepository && !ownerSame(a.top, b.top) && ownerExactScope(a.top.canonical, b.top.canonical) {
						row.Relation = "nested"
						break
					}
				}
			}
		}
		rows[i] = row
	}
	return rows, nil
}
