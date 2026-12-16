//go:build windows

package sessionstore

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

func historyIdentity(f *os.File, _ os.FileInfo) (string, string, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &info); err != nil {
		return "", "", err
	}
	// ChangeTime tracks in-place metadata/content changes even if a filesystem
	// utility restores LastWriteTime. Keep file identity as well for atomic swaps.
	var basic struct {
		Created, Accessed, Written, Changed int64
		Attributes, Padding                 uint32
	}
	if err := windows.GetFileInformationByHandleEx(windows.Handle(f.Fd()), windows.FileBasicInfo, (*byte)(unsafe.Pointer(&basic)), uint32(unsafe.Sizeof(basic))); err != nil {
		return "", "", err
	}
	return fmt.Sprintf("%x/%x/%x/%d", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow, basic.Created), fmt.Sprint(basic.Changed), nil
}

func openHistoryFile(path string) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(h), path), nil
}
