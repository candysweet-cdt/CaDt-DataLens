package memo

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// saveConflict refuses to reload over an unsaved draft until one bounded,
// owner-readable copy in the same scope has been synced, closed and read back.
// Slots are never overwritten. Identical retries reuse the same verified file.
// A partial copy, full directory or unwritable disk cannot authorize reload.
func saveConflict(root, doc, reason string) SaveResult {
	result := SaveResult{Conflict: true, Error: conflictPrefix + reason}
	if err := os.MkdirAll(root, 0700); err != nil {
		return result
	}
	scoped, err := os.OpenRoot(root)
	if err != nil {
		return result
	}
	defer scoped.Close()
	for i := 1; i <= 8; i++ {
		name := fmt.Sprintf("memo-conflict-%02d.json", i)
		info, err := scoped.Lstat(name)
		if err == nil {
			if !info.Mode().IsRegular() || info.Size() != int64(len(doc)) {
				continue
			}
		} else if os.IsNotExist(err) {
			f, err := scoped.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
			if os.IsExist(err) {
				continue
			}
			if err != nil {
				return result
			}
			n, writeErr := io.WriteString(f, doc)
			if writeErr == nil && n == len(doc) {
				writeErr = f.Sync()
			}
			closeErr := f.Close()
			if writeErr != nil || n != len(doc) || closeErr != nil {
				return result
			}
		} else {
			return result
		}
		f, err := scoped.Open(name)
		if err != nil {
			continue
		}
		persisted, readErr := io.ReadAll(io.LimitReader(f, int64(len(doc))+1))
		closeErr := f.Close()
		if readErr == nil && closeErr == nil && string(persisted) == doc {
			result.RecoveryFile = filepath.Join(root, name)
			return result
		}
	}
	result.Error += "；无法验证冲突草稿副本（最多保留 8 份），请保留当前窗口"
	return result
}
