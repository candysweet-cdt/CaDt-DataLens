package workspaceprofile

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// The display path stays as chosen so the legacy project key cannot silently
// change. Disk proofs use the canonical directory and filesystem identity.
type dirIdentity struct {
	path      string
	canonical string
	info      os.FileInfo
}

func localKey(path string) string {
	if path == "" {
		return ""
	}
	return strings.ToLower(strings.TrimRight(filepath.ToSlash(filepath.Clean(path)), "/"))
}

func inspectDir(path string) (dirIdentity, error) {
	if !filepath.IsAbs(path) || (runtime.GOOS == "windows" && strings.HasPrefix(strings.ReplaceAll(path, "/", "\\"), "\\\\")) {
		return dirIdentity{}, fmt.Errorf("%w：此功能暂不支持非本机目录", ErrInvalid)
	}
	path = filepath.Clean(path)
	real, info, err := finalLocalDir(path)
	if err != nil {
		return dirIdentity{}, err
	}
	if !info.IsDir() {
		return dirIdentity{}, fmt.Errorf("%w：不是目录", ErrInvalid)
	}
	return dirIdentity{path: path, canonical: real, info: info}, nil
}

func dirsOverlap(a, b dirIdentity) (bool, error) {
	if os.SameFile(a.info, b.info) {
		return true, nil
	}
	isAncestor := func(proposed dirIdentity, candidate dirIdentity) (bool, error) {
		for current := candidate.canonical; ; {
			parent := filepath.Dir(current)
			if parent == current {
				return false, nil
			}
			info, err := os.Stat(parent)
			if err != nil {
				return false, err
			}
			if os.SameFile(proposed.info, info) {
				return true, nil
			}
			current = parent
		}
	}
	if yes, err := isAncestor(a, b); yes || err != nil {
		return yes, err
	}
	return isAncestor(b, a)
}
