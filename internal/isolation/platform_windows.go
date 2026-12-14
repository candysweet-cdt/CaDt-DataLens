//go:build windows

package isolation

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

const canRetireOriginal = true

func unsafeEntry(fi fs.FileInfo) bool {
	a, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	return !ok || fi.Mode()&fs.ModeSymlink != 0 || a.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}
func localVolume(dir string) bool {
	vol := filepath.VolumeName(dir)
	if len(vol) != 2 || vol[1] != ':' || strings.HasPrefix(dir, "\\") {
		return false
	}
	ptr, e := windows.UTF16PtrFromString(vol + "\\")
	if e != nil {
		return false
	}
	var fileSystem [64]uint16
	if windows.GetDriveType(ptr) != windows.DRIVE_FIXED ||
		windows.GetVolumeInformation(ptr, nil, 0, nil, nil, nil, &fileSystem[0], uint32(len(fileSystem))) != nil {
		return false
	}
	// Recovery and exclusive publication have only been exercised on NTFS.
	return strings.EqualFold(windows.UTF16ToString(fileSystem[:]), "NTFS")
}
func singleLink(f *os.File) bool {
	var info windows.ByHandleFileInformation
	return windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &info) == nil && info.NumberOfLinks == 1
}

// Hold a kernel-enforced deny-write share, not an advisory byte lock.
// A writer that already has FILE_SHARE_DELETE still prevents acquisition.
// The kernel keeps this share rule on the original inode across our rename.
// FILE_SHARE_DELETE is necessary for the protected rename; an editor may
// still replace the path, which we detect separately by file identity.
func pinOriginal(root *os.Root, rel string) (*os.File, error) {
	fi, err := root.Lstat(rel)
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() || unsafeEntry(fi) {
		return nil, errors.New("无法保护特殊文件")
	}
	name := filepath.Join(root.Name(), filepath.FromSlash(rel))
	p, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, fmt.Errorf("无法排除并发写入，请保存并关闭该文件后重试：%w", err)
	}
	f := os.NewFile(uintptr(h), name)
	if !samePinned(root, rel, f) {
		f.Close()
		return nil, errors.New("文件已被替换，未取得原件保护")
	}
	return f, nil
}

func identity(r *os.Root) (string, error) {
	f, e := r.Open(".")
	if e != nil {
		return "", e
	}
	defer f.Close()
	var v windows.ByHandleFileInformation
	if e = windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &v); e != nil {
		return "", e
	}
	return fmt.Sprintf("%x:%x:%x", v.VolumeSerialNumber, v.FileIndexHigh, v.FileIndexLow), nil
}
