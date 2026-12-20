package workspaceprofile

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	browseDefaultLimit = 128
	browseMaxLimit     = 512
	browseMaxPath      = 16 << 10
	browseMaxDepth     = 128
	browseMaxBytes     = 512 << 10
)

var (
	ErrBrowseProtected = errors.New("不能浏览受保护目录或重解析点")
	ErrBrowseOffline   = errors.New("源文件夹或目录不可用，请刷新后重试")
)

type BrowseEntry struct {
	Name         string `json:"name"`
	RelativePath string `json:"relativePath"`
	IsDir        bool   `json:"isDir"`
}

type BrowsePage struct {
	Reference
	Revision  int           `json:"revision"`
	Entries   []BrowseEntry `json:"entries"`
	Truncated bool          `json:"truncated"`
}

func browseProtected(name string) bool {
	return strings.EqualFold(name, ".cadt") || strings.EqualFold(name, ".git")
}

func exactBrowsePath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func (s Store) browseTarget(ref Reference, revision int) (Candidate, error) {
	if ref.RootID == "" || ref.WorkspaceID == "" || revision <= 0 || len(ref.RelativePath) >= browseMaxPath {
		return Candidate{}, ErrInvalid
	}
	clean, code := FoldRelative(ref.RelativePath, Directory)
	if code != OK || clean != ref.RelativePath || strings.Count(clean, "/") >= browseMaxDepth {
		return Candidate{}, ErrInvalid
	}
	for _, segment := range strings.Split(clean, "/") {
		if browseProtected(segment) {
			return Candidate{}, ErrBrowseProtected
		}
	}
	profiles, err := s.List()
	if err != nil {
		return Candidate{}, err
	}
	for _, profile := range profiles {
		if profile.ID == ref.WorkspaceID && profile.Revision == revision {
			if target, code := ResolveReference(profile, ref, Directory); code == OK {
				return target, nil
			}
		}
	}
	return Candidate{}, ErrConflict
}

func browseDirIdentity(path string) (dirIdentity, error) {
	for _, component := range strings.FieldsFunc(path, func(r rune) bool { return r == '/' || r == '\\' }) {
		if browseProtected(component) {
			return dirIdentity{}, ErrBrowseProtected
		}
	}
	// Check each ancestor without following its last component first. Do not
	// open a reparse target even for identity metadata when it is visible here.
	path = filepath.Clean(path)
	current := filepath.VolumeName(path) + string(filepath.Separator)
	relative := strings.TrimPrefix(path, current)
	for _, part := range strings.Split(relative, string(filepath.Separator)) {
		if part == "" {
			continue
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if err != nil {
			return dirIdentity{}, ErrBrowseOffline
		}
		if info.Mode().Type() != os.ModeDir {
			return dirIdentity{}, ErrBrowseProtected
		}
	}
	identity, err := inspectDir(path)
	if err != nil {
		return dirIdentity{}, ErrBrowseOffline
	}
	// Reading by a registration-time display path must not follow a re-pointed
	// root, its renamed ancestor, 8.3 aliases, or an internal link.
	if !exactBrowsePath(path, identity.canonical) {
		return dirIdentity{}, ErrBrowseProtected
	}
	return identity, nil
}

func verifyBrowseDirectory(root *os.Root, rel string) (os.FileInfo, error) {
	if rel == "" {
		return root.Stat(".")
	}
	path := ""
	var last os.FileInfo
	for _, part := range strings.Split(rel, "/") {
		path = filepath.Join(path, part)
		info, err := root.Lstat(path)
		if err != nil {
			return nil, ErrBrowseOffline
		}
		if info.Mode().Type() != os.ModeDir {
			return nil, ErrBrowseProtected
		}
		last = info
	}
	return last, nil
}

// Browse reads a bounded directory page for one saved member. It neither
// authorizes subsequent file opens by the caller nor creates a grant.
func (s Store) Browse(ref Reference, revision, limit int) (BrowsePage, error) {
	if limit <= 0 {
		limit = browseDefaultLimit
	}
	limit = min(limit, browseMaxLimit)
	target, err := s.browseTarget(ref, revision)
	if err != nil {
		return BrowsePage{}, err
	}
	before, err := browseDirIdentity(target.ActualRoot)
	if err != nil {
		return BrowsePage{}, err
	}
	storeDir, err := inspectDir(s.Root)
	if err != nil {
		return BrowsePage{}, ErrBrowseOffline
	}
	if overlaps, err := dirsOverlap(storeDir, before); err != nil || overlaps {
		return BrowsePage{}, ErrBrowseProtected
	}
	root, err := os.OpenRoot(before.canonical)
	if err != nil {
		return BrowsePage{}, ErrBrowseOffline
	}
	defer root.Close()
	rootInfo, err := root.Stat(".")
	if err != nil || !os.SameFile(before.info, rootInfo) {
		return BrowsePage{}, ErrBrowseOffline
	}
	logicalPath := filepath.Join(before.canonical, filepath.FromSlash(ref.RelativePath))
	checked, err := verifyBrowseDirectory(root, ref.RelativePath)
	if err != nil {
		return BrowsePage{}, err
	}
	dirIdentity, err := browseDirIdentity(logicalPath)
	if err != nil {
		return BrowsePage{}, err
	}
	if !os.SameFile(dirIdentity.info, checked) {
		return BrowsePage{}, ErrBrowseOffline
	}
	openPath := filepath.FromSlash(ref.RelativePath)
	if openPath == "" {
		openPath = "."
	}
	dir, err := root.Open(openPath)
	if err != nil {
		return BrowsePage{}, ErrBrowseOffline
	}
	defer dir.Close()
	info, err := dir.Stat()
	if err != nil || !info.IsDir() || !os.SameFile(checked, info) {
		return BrowsePage{}, ErrBrowseOffline
	}
	page, err := browsePage(dir, ref, revision, limit)
	if err != nil {
		return BrowsePage{}, err
	}
	after, err := browseDirIdentity(target.ActualRoot)
	if err != nil || !os.SameFile(before.info, after.info) {
		return BrowsePage{}, ErrBrowseOffline
	}
	resolvedAfter, err := browseDirIdentity(logicalPath)
	if err != nil || !os.SameFile(info, resolvedAfter.info) {
		return BrowsePage{}, ErrBrowseOffline
	}
	finalDir, err := verifyBrowseDirectory(root, ref.RelativePath)
	if err != nil || !os.SameFile(info, finalDir) {
		return BrowsePage{}, ErrBrowseOffline
	}
	current, err := s.browseTarget(ref, revision)
	if err != nil || current != target {
		return BrowsePage{}, ErrConflict
	}
	return page, nil
}

func browsePage(dir *os.File, ref Reference, revision, limit int) (BrowsePage, error) {
	raw, err := dir.ReadDir(limit + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return BrowsePage{}, ErrBrowseOffline
	}
	page := BrowsePage{Reference: ref, Revision: revision, Entries: make([]BrowseEntry, 0, min(len(raw), limit))}
	if len(raw) > limit {
		raw, page.Truncated = raw[:limit], true
	}
	projected := 0
	for _, entry := range raw {
		name := entry.Name()
		if browseProtected(name) || !utf8.ValidString(name) || entry.Type() != 0 && entry.Type() != os.ModeDir {
			continue
		}
		kind := entry.IsDir()
		purpose := File
		if kind {
			purpose = Directory
		}
		if clean, code := FoldRelative(name, purpose); code != OK || clean != name || strings.Contains(clean, "/") {
			continue
		}
		rel := name
		if ref.RelativePath != "" {
			rel = ref.RelativePath + "/" + name
		}
		projected += len(rel) + len(name)
		if projected > browseMaxBytes {
			page.Truncated = true
			break
		}
		page.Entries = append(page.Entries, BrowseEntry{Name: name, RelativePath: rel, IsDir: kind})
	}
	slices.SortFunc(page.Entries, func(a, b BrowseEntry) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Name, b.Name)
	})
	return page, nil
}
