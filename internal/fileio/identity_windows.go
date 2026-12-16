package fileio

import (
	"fmt"
	"golang.org/x/sys/windows"
	"os"
)

// Read from the open handle, not a second path lookup. An editor can recreate a
// file and restore its mtime; the volume and file index still identify the swap.
func fileIdentity(f *os.File, _ os.FileInfo) (string, bool, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &info); err != nil {
		return "", false, err
	}
	return fmt.Sprintf("%x:%x:%x:%x", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow, info.CreationTime.Nanoseconds()), info.NumberOfLinks == 1, nil
}

// Keep writers out while publishing. Sharing deletion is necessary for the
// rename, so we still perform the last identity check at the target path.
func holdOriginal(path string) (*os.File, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, fmt.Errorf("文件无法取得保存保护，请检查是否正被占用：%w", err)
	}
	return os.NewFile(uintptr(h), path), nil
}
