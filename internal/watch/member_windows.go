//go:build windows

package watch

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func watchMemberDirectory(d MemberDirectory, stop <-chan struct{}, emit func([]watchEvent, bool), ready func()) error {
	return watchDirectoryScopedChecked(d.Directory, false, stop, emit, ready, func(handle windows.Handle) error {
		var buf [32768]uint16
		n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
		if err != nil || n == 0 || n >= uint32(len(buf)) ||
			!strings.EqualFold(filepath.Clean(strings.TrimPrefix(windows.UTF16ToString(buf[:n]), `\\?\`)), filepath.Clean(d.Directory)) {
			return errors.New("attached directory no longer resolves to the registered path")
		}
		var duplicate windows.Handle
		proc := windows.CurrentProcess()
		if err := windows.DuplicateHandle(proc, handle, proc, &duplicate, 0, false, windows.DUPLICATE_SAME_ACCESS); err != nil {
			return err
		}
		f := os.NewFile(uintptr(duplicate), d.Directory)
		if f == nil {
			_ = windows.CloseHandle(duplicate)
			return errors.New("cannot verify attached directory")
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.IsDir() || !os.SameFile(d.Identity, info) {
			return errors.New("attached directory identity changed")
		}
		return nil
	})
}
