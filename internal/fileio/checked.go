package fileio

import (
	"crypto/rand"
	"crypto/sha256"
	"datalens/internal/atomfile"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// SaveFile and SaveFileChecked share the same critical section across windows.
// The lock is in-process, not a cross-process compare-and-swap: an external
// replacement between the final version check and rename is still possible.
func saveChecked(path string, raw []byte, expect string) (*SaveFileResult, error) {
	return saveCheckedReceipt(path, raw, expect, nil)
}

func saveCheckedReceipt(path string, raw []byte, expect string, capture *receiptCapture) (*SaveFileResult, error) {
	if len(raw) > maxFileBytes {
		return nil, errors.New("保存内容超过 100 MB 上限")
	}
	target, err := physicalPath(path)
	if err != nil {
		return saveFailure(err)
	}
	stripe := documentLock(target)
	stripe.Lock()
	defer stripe.Unlock()

	// Resolve again inside the lock: an alias can be redirected while waiting.
	if latest, e := physicalPath(path); e != nil || pathID(latest) != pathID(target) {
		return saveFailure(ErrFileChanged)
	}
	if capture != nil && (pathID(target) != pathID(path) || !capture.allowed()) {
		return nil, ErrReceiptUnavailable
	}
	var before *diskSnapshot
	if capture == nil {
		before, err = snapshot(target, false)
	} else {
		before, err = snapshotLimit(target, true, receiptLimit)
	}
	if capture != nil && err == nil {
		if capture.absent {
			return &SaveFileResult{Conflict: true}, nil
		}
		if !receiptText(before.raw) {
			return nil, ErrReceiptUnavailable
		}
	}
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) || expect != "" {
			return saveFailure(err)
		}
		// Only a force/new save may create. Do not overwrite a file which
		// appeared after the stat; atomfile checks again at publication.
		if capture != nil {
			if !capture.allowed() {
				return nil, ErrReceiptUnavailable
			}
			capture.attempted = true
		}
		if err := atomfile.CreateFileAtomic(target, raw); err != nil {
			return nil, err
		}
	} else {
		stamp := formatFileMtime(before.info.ModTime())
		if expect != "" && expect != before.version && expect != stamp {
			return &SaveFileResult{Conflict: true, Mtime: stamp}, nil
		}
		if !before.single || before.info.Mode().Perm()&0222 == 0 {
			return nil, errors.New("只读文件或多重硬链接不能安全替换，请另存为")
		}
		if capture != nil {
			if !capture.allowed() {
				return nil, ErrReceiptUnavailable
			}
			capture.attempted = true
		}
		if err := replaceChecked(path, target, raw, before); err != nil {
			return saveFailure(err)
		}
	}
	// Never acknowledge success against another writer's bytes.
	after, err := snapshot(path, false)
	if err != nil || after.hash != sha256.Sum256(raw) {
		return nil, errors.New("写入后磁盘版本无法确认，请保留编辑内容并检查原文件")
	}
	if capture != nil && capture.allowed() {
		capture.receipt = &WriteReceipt{After: string(raw), AfterVersion: after.version, BeforeExists: before != nil}
		if before != nil {
			capture.receipt.Before = string(before.raw)
			capture.receipt.BeforeVersion = before.version
		}
	}
	return &SaveFileResult{OK: true, Mtime: formatFileMtime(after.info.ModTime()), Version: after.version}, nil
}

func saveFailure(err error) (*SaveFileResult, error) {
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, ErrFileChanged) {
		return &SaveFileResult{Conflict: true, Deleted: errors.Is(err, os.ErrNotExist)}, nil
	}
	return nil, err
}

// Unlike an unconditional atomic write, recheck identity, bytes and aliases
// *after* the temporary file is durable. Pin the directory for all mutations.
func replaceChecked(path, target string, raw []byte, before *diskSnapshot) error {
	root, err := os.OpenRoot(filepath.Dir(target))
	if err != nil {
		return err
	}
	defer root.Close()
	name := filepath.Base(target)
	tmp := ".cadt-edit-" + rand.Text() + ".tmp"
	stage, err := root.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	created, err := stage.Stat()
	if err != nil {
		stage.Close()
		return err
	}
	defer func() {
		if info, e := root.Lstat(tmp); e == nil && os.SameFile(info, created) {
			_ = root.Remove(tmp)
		}
	}()
	if err = writeStage(stage, raw, before.info.Mode().Perm()); err != nil {
		return err
	}
	held, err := holdOriginal(target)
	if err != nil {
		return err
	}
	defer held.Close()
	pinned, err := held.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(before.info, pinned) {
		return ErrFileChanged
	}
	current, err := snapshot(path, false)
	if err != nil {
		return err
	}
	if current.version != before.version || !current.single || current.info.Mode() != before.info.Mode() {
		return ErrFileChanged
	}
	// Never rename a replacement stage or overwrite a rebound target.
	at, err := root.Lstat(name)
	if err != nil {
		return err
	}
	st, err := root.Lstat(tmp)
	if err != nil {
		return err
	}
	if !at.Mode().IsRegular() || !st.Mode().IsRegular() || !os.SameFile(at, before.info) || !os.SameFile(st, created) {
		return ErrFileChanged
	}
	return root.Rename(tmp, name)
}

func writeStage(stage *os.File, raw []byte, mode os.FileMode) error {
	n, err := stage.Write(raw)
	if err == nil && n != len(raw) {
		err = io.ErrShortWrite
	}
	if err == nil {
		err = stage.Chmod(mode)
	}
	if err == nil {
		err = stage.Sync()
	}
	if err = errors.Join(err, stage.Close()); err != nil {
		return fmt.Errorf("临时文件写入失败，未替换原件：%w", err)
	}
	return nil
}
