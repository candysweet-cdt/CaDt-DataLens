//go:build windows

package workspaceprofile

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/windows"
)

var (
	ErrMemberReadType    = errors.New("这里只能读取普通的 UTF-8 文本文件")
	ErrMemberReadLimit   = errors.New("文件超过文本预览大小上限")
	ErrMemberReadChanged = errors.New("文件或工作区配置已变化，请重新选择")
)

// ReadMemberText confines one bounded, ordinary Windows text read. It is an OS
// containment primitive, not authorization: callers must be a trusted
// user-driven preview or enforce the session's original read policy first.
// Successful replies must not be used to establish the legacy write baseline.
func (s Store) ReadMemberText(ctx context.Context, ref Reference, revision, limit int) (MemberText, error) {
	if ctx == nil {
		return MemberText{}, ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return MemberText{}, err
	}
	if limit <= 0 {
		limit = memberReadMaxBytes
	}
	limit = min(limit, memberReadMaxBytes)
	rel, code := FoldRelative(ref.RelativePath, File)
	if code != OK || rel != ref.RelativePath {
		return MemberText{}, ErrInvalid
	}
	target, err := s.memberReadTarget(ref, revision)
	if err != nil {
		return MemberText{}, err
	}
	before, err := browseDirIdentity(target.ActualRoot)
	if err != nil {
		return MemberText{}, err
	}
	sensitive, err := inspectDir(s.Root)
	if err != nil {
		return MemberText{}, ErrBrowseOffline
	}
	if overlap, err := dirsOverlap(sensitive, before); err != nil || overlap {
		return MemberText{}, ErrBrowseProtected
	}
	root, err := os.OpenRoot(before.canonical)
	if err != nil {
		return MemberText{}, ErrBrowseOffline
	}
	defer root.Close()
	rootInfo, err := root.Stat(".")
	if err != nil || !os.SameFile(before.info, rootInfo) {
		return MemberText{}, ErrMemberReadChanged
	}

	dir, _ := splitMemberReadPath(ref.RelativePath)
	relPath := filepath.FromSlash(ref.RelativePath)
	where := filepath.Join(before.canonical, relPath)
	original, err := statMemberText(root, dir, relPath)
	if err != nil {
		return MemberText{}, err
	}
	if original.Size() > int64(limit) {
		return MemberText{}, ErrMemberReadLimit
	}
	if err := ctx.Err(); err != nil {
		return MemberText{}, err
	}
	file, err := root.Open(relPath)
	if err != nil {
		return MemberText{}, ErrBrowseOffline
	}
	defer file.Close()
	if err := verifyMemberTextHandle(file, where, original); err != nil {
		return MemberText{}, err
	}
	raw, err := io.ReadAll(io.LimitReader(file, int64(limit)+1))
	if err != nil {
		return MemberText{}, ErrBrowseOffline
	}
	if len(raw) > limit {
		return MemberText{}, ErrMemberReadLimit
	}
	if int64(len(raw)) != original.Size() {
		return MemberText{}, ErrMemberReadChanged
	}
	if err := verifyMemberTextHandle(file, where, original); err != nil {
		return MemberText{}, err
	}
	latest, err := statMemberText(root, dir, relPath)
	if err != nil || !sameMemberTextFile(original, latest) {
		return MemberText{}, ErrMemberReadChanged
	}
	after, err := browseDirIdentity(target.ActualRoot)
	if err != nil || !os.SameFile(before.info, after.info) {
		return MemberText{}, ErrMemberReadChanged
	}
	authoritative, err := s.memberReadTarget(ref, revision)
	if err != nil || authoritative != target {
		return MemberText{}, ErrMemberReadChanged
	}
	if err := ctx.Err(); err != nil {
		return MemberText{}, err
	}
	text := bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf})
	if !utf8.Valid(text) || bytes.IndexFunc(text, func(r rune) bool {
		return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t'
	}) >= 0 {
		return MemberText{}, ErrMemberReadType
	}
	return MemberText{Reference: ref, Revision: revision, Text: string(text), ByteCount: len(raw)}, nil
}

func (s Store) memberReadTarget(ref Reference, revision int) (Candidate, error) {
	target, err := s.browseTarget(ref, revision)
	switch {
	case err == nil:
		return target, nil
	case errors.Is(err, ErrConflict):
		return Candidate{}, ErrConflict
	case errors.Is(err, ErrInvalid):
		return Candidate{}, ErrInvalid
	case errors.Is(err, ErrBrowseProtected):
		return Candidate{}, ErrBrowseProtected
	default:
		// Do not send store or operating-system paths back to the tool/UI.
		return Candidate{}, ErrUnavailable
	}
}

func splitMemberReadPath(rel string) (string, string) {
	dir, base := path.Split(rel)
	return strings.TrimSuffix(dir, "/"), base
}

func statMemberText(root *os.Root, parent, relative string) (os.FileInfo, error) {
	if _, err := verifyBrowseDirectory(root, parent); err != nil {
		return nil, err
	}
	fi, err := root.Lstat(relative)
	if err != nil {
		return nil, ErrBrowseOffline
	}
	if !fi.Mode().IsRegular() {
		return nil, ErrMemberReadType
	}
	data, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	if !ok || data.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_OFFLINE|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
		return nil, ErrBrowseProtected
	}
	return fi, nil
}

func sameMemberTextFile(a, b os.FileInfo) bool {
	return a != nil && b != nil && b.Mode().IsRegular() && os.SameFile(a, b) &&
		b.Size() == a.Size() && b.ModTime().Equal(a.ModTime())
}

func verifyMemberTextHandle(file *os.File, expected string, original os.FileInfo) error {
	info, err := file.Stat()
	if err != nil || !sameMemberTextFile(original, info) {
		return ErrMemberReadChanged
	}
	handle := windows.Handle(file.Fd())
	kind, err := windows.GetFileType(handle)
	if err != nil || kind != windows.FILE_TYPE_DISK {
		return ErrMemberReadType
	}
	var meta windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &meta); err != nil || meta.NumberOfLinks != 1 ||
		meta.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_OFFLINE|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
		return ErrBrowseProtected
	}
	var buf [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
	if err != nil || n == 0 || n >= uint32(len(buf)) {
		return ErrBrowseProtected
	}
	current := strings.TrimPrefix(windows.UTF16ToString(buf[:n]), `\\?\`)
	if !exactBrowsePath(expected, current) {
		return ErrBrowseProtected
	}
	return nil
}
