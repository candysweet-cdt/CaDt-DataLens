//go:build windows

package workspaceprofile

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// A path stat on Windows may lazily take its file identity from the path
// later, after a rename/replacement. Capture both identity and final path
// from this original open handle, and retain only the eager FileInfo.
func finalLocalDir(path string) (string, os.FileInfo, error) {
	volume := filepath.VolumeName(path)
	v, err := windows.UTF16PtrFromString(volume + "\\")
	if err != nil || len(volume) != 2 || windows.GetDriveType(v) != windows.DRIVE_FIXED {
		return "", nil, ErrInvalid
	}
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", nil, err
	}
	h, err := windows.CreateFile(p, windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", nil, err
	}
	f := os.NewFile(uintptr(h), path)
	if f == nil {
		_ = windows.CloseHandle(h)
		return "", nil, ErrInvalid
	}
	defer f.Close()
	var buf [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(h, &buf[0], uint32(len(buf)), 0)
	if err != nil {
		return "", nil, err
	}
	if n == 0 || n >= uint32(len(buf)) {
		return "", nil, ErrInvalid
	}
	resolved := strings.TrimPrefix(windows.UTF16ToString(buf[:n]), `\\?\`)
	vol := filepath.VolumeName(resolved)
	if len(vol) != 2 || !filepath.IsAbs(resolved) {
		return "", nil, ErrInvalid
	}
	v, err = windows.UTF16PtrFromString(vol + "\\")
	if err != nil || windows.GetDriveType(v) != windows.DRIVE_FIXED {
		return "", nil, ErrInvalid
	}
	info, err := f.Stat()
	if err != nil {
		return "", nil, err
	}
	return resolved, info, nil
}
