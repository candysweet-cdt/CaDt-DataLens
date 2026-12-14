//go:build windows

package steward

import (
	"golang.org/x/sys/windows"
	"os"
)

func directoryIdentity(f *os.File) (string, error) {
	var v windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &v); err != nil {
		return "", err
	}
	return digest(v.VolumeSerialNumber, v.FileIndexHigh, v.FileIndexLow, v.CreationTime), nil
}
