package fileio

import (
	"crypto/sha256"
	"datalens/internal/pathkey"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

// All Files instances share the same document stripes. Never evict a lock
// while another window can be waiting for it. No path or buffer is retained.
var documentLocks [256]sync.RWMutex

func documentLock(target string) *sync.RWMutex {
	return &documentLocks[sha256.Sum256([]byte(pathID(target)))[0]]
}

// Windows readers opened without FILE_SHARE_DELETE can briefly prevent a
// rename. Coordinate editor reads too; writers call snapshot under their lock.
func readSnapshot(path string, withBytes bool) (*diskSnapshot, error) {
	target, err := physicalPath(path)
	if err != nil {
		return nil, err
	}
	lock := documentLock(target)
	lock.RLock()
	defer lock.RUnlock()
	if strings.EqualFold(filepath.Ext(path), ".dlmap") && withBytes {
		return snapshotLimit(path, true, 2<<20)
	}
	return snapshot(path, withBytes)
}

func physicalPath(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", errors.New("缺少文件路径")
	}
	full, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	target, err := filepath.EvalSymlinks(full)
	if err == nil {
		return target, nil
	}
	// A removed regular document must still be findable for recovery. Never
	// treat a broken symlink as a request to create over the link.
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if _, e := os.Lstat(full); !errors.Is(e, os.ErrNotExist) {
		return "", err
	}
	parent, e := filepath.EvalSymlinks(filepath.Dir(full))
	if e != nil {
		return "", e
	}
	return filepath.Join(parent, filepath.Base(full)), nil
}

func pathID(name string) string {
	if runtime.GOOS == "windows" {
		return pathkey.Fold(name)
	}
	return name
}

// DocumentKey normalizes casing and symlink aliases without relying on a file
// ID that necessarily changes across atomic saves.
func DocumentKey(path string) (string, error) {
	real, err := physicalPath(path)
	if err != nil {
		return "", err
	}
	return pathID(real), nil
}

type diskSnapshot struct {
	info    os.FileInfo
	single  bool
	version string
	hash    [32]byte
	raw     []byte
}

var ErrFileChanged = errors.New("磁盘文件已经变化，请重新打开")

// snapshot hashes bytes from the same handle used to decode the document.
// Probes and save checks stream to the digest instead of building a second
// decoded editor model. Refuse growth/truncation while the read is in flight.
func snapshot(path string, withBytes bool) (*diskSnapshot, error) {
	return snapshotLimit(path, withBytes, maxFileBytes)
}

func snapshotLimit(path string, withBytes bool, limit int64) (*diskSnapshot, error) {
	return snapshotFrom(os.Stat, os.Open, path, withBytes, limit)
}

func snapshotFrom(stat func(string) (os.FileInfo, error), open func(string) (*os.File, error), path string, withBytes bool, limit int64) (*diskSnapshot, error) {
	check, err := stat(path)
	if err != nil {
		return nil, err
	}
	if !check.Mode().IsRegular() {
		return nil, fmt.Errorf("不是普通文件：%s", filepath.Base(path))
	}
	f, err := open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || !os.SameFile(info, check) {
		return nil, ErrFileChanged
	}
	if info.Size() > maxFileBytes {
		return nil, fmt.Errorf("文件超过 100 MB，拒绝打开：%s", filepath.Base(path))
	}
	if withBytes && info.Size() > limit {
		return nil, ErrReceiptUnavailable
	}
	id, single, err := fileIdentity(f, info)
	if err != nil {
		return nil, err
	}
	s := &diskSnapshot{info: info, single: single}
	if withBytes {
		s.raw = make([]byte, info.Size())
		if _, err := io.ReadFull(f, s.raw); err != nil {
			return nil, err
		}
		s.hash = sha256.Sum256(s.raw)
	} else {
		h := sha256.New()
		if _, err := io.CopyN(h, f, info.Size()); err != nil {
			return nil, err
		}
		copy(s.hash[:], h.Sum(nil))
	}
	current, err := stat(path)
	if err != nil {
		return nil, err
	}
	if !os.SameFile(info, current) || info.Size() != current.Size() || !info.ModTime().Equal(current.ModTime()) {
		return nil, ErrFileChanged
	}
	stamp := fmt.Sprintf("%s:%s:%o:%t", id, formatFileMtime(info.ModTime()), info.Mode(), single)
	s.version = fmt.Sprintf("v1:%x:%x", sha256.Sum256([]byte(stamp)), s.hash)
	return s, nil
}

// DocumentVersion is a package helper, not a new Wails Files method.
func DocumentVersion(path string) (string, error) {
	s, err := readSnapshot(path, false)
	if err != nil {
		return "", err
	}
	return s.version, nil
}
