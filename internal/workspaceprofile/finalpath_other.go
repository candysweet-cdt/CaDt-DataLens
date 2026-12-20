//go:build !windows

package workspaceprofile

import (
	"os"
	"path/filepath"
)

func finalLocalDir(path string) (string, os.FileInfo, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", nil, err
	}
	f, err := os.Open(resolved)
	if err != nil {
		return "", nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	return resolved, info, err
}
