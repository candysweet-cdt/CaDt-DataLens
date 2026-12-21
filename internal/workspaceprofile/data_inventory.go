// Bounded inventory and copy for one managed data tree. This never walks the
// project root, follows links, publishes a location, or removes a source.
package workspaceprofile

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	maxDataMigrationEntries = 24000
	maxDataMigrationBytes   = 16 << 30
)

var (
	ErrDataBusy      = errors.New("工作区数据仍在使用，结束任务后重试")
	ErrDataUnsafe    = errors.New("工作区数据包含无法安全迁移的对象")
	ErrDataBudget    = errors.New("工作区数据超过本次迁移的安全预算")
	ErrDataChanged   = errors.New("工作区数据在确认或复制后发生变化，请重新核对")
	ErrDataCollision = errors.New("目标已有不同的工作区数据，未覆盖或合并")
)

type dataEntry struct {
	rel    string
	dir    bool
	size   int64
	mtime  int64
	digest string
}
type dataInventory struct {
	exists    bool
	entries   []dataEntry
	files     int
	bytes     int64
	digest    string
	updatedAt int64
}

func ordinaryDataRoot(path string) (*os.Root, bool, error) {
	before, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if before.Mode().Type() != os.ModeDir {
		return nil, false, ErrDataUnsafe
	}
	identity, err := inspectDir(path)
	if err != nil {
		return nil, false, err
	}
	if localKey(identity.path) != localKey(identity.canonical) || !os.SameFile(before, identity.info) {
		return nil, false, ErrDataUnsafe
	}
	root, err := os.OpenRoot(identity.canonical)
	if err != nil {
		return nil, false, err
	}
	after, err := root.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		_ = root.Close()
		return nil, false, ErrDataChanged
	}
	return root, true, nil
}

func inventoryData(ctx context.Context, path string) (dataInventory, error) {
	root, exists, err := ordinaryDataRoot(path)
	if err != nil || !exists {
		return dataInventory{}, err
	}
	defer root.Close()
	return inventoryDataAt(ctx, root)
}

func inventoryDataAt(ctx context.Context, root *os.Root) (dataInventory, error) {
	return inventoryDataAtMode(ctx, root, false)
}

func inventoryDataSkippingWorktree(ctx context.Context, path string) (dataInventory, error) {
	root, exists, err := ordinaryDataRoot(path)
	if err != nil || !exists {
		return dataInventory{}, err
	}
	defer root.Close()
	return inventoryDataAtMode(ctx, root, true)
}

func inventoryDataAtMode(ctx context.Context, root *os.Root, skipWorktree bool) (dataInventory, error) {
	inv := dataInventory{exists: true}
	err := walkDataTree(ctx, root, func(rel string, fi fs.FileInfo) (bool, error) {
		if !fs.ValidPath(rel) || strings.ContainsAny(rel, "\\\x00") {
			return false, ErrDataUnsafe
		}
		child := filepath.FromSlash(rel)
		if strings.EqualFold(rel, "worktree") {
			// Worktrees may contain a whole checkout or live Git references.
			// Inspect no descendants, even when the directory is not empty.
			if skipWorktree {
				if fi.Mode().Type() != os.ModeDir {
					return false, ErrDataUnsafe
				}
				return false, nil
			}
			if fi.Mode().Type() != os.ModeDir {
				return false, ErrDataBusy
			}
			folder, err := root.Open(child)
			if err != nil {
				return false, err
			}
			defer folder.Close()
			opened, err := folder.Stat()
			if err != nil || opened.Mode().Type() != os.ModeDir || !os.SameFile(fi, opened) {
				return false, ErrDataChanged
			}
			page, readErr := folder.ReadDir(1)
			if len(page) != 0 {
				return false, ErrDataBusy
			}
			if !errors.Is(readErr, io.EOF) {
				if readErr != nil {
					return false, readErr
				}
				return false, ErrDataChanged
			}
			return false, nil
		}
		if strings.EqualFold(filepath.Base(rel), ".git") {
			return false, ErrDataUnsafe
		}
		if fi.Mode().Type() != os.ModeDir && !fi.Mode().IsRegular() {
			return false, ErrDataUnsafe
		}
		if workspaceDataRuntimeLock(rel) {
			if !fi.Mode().IsRegular() {
				return false, ErrDataUnsafe
			}
			return false, nil
		}
		entry := dataEntry{rel: rel, dir: fi.IsDir(), mtime: fi.ModTime().UnixMilli()}
		if entry.mtime > inv.updatedAt {
			inv.updatedAt = entry.mtime
		}
		if !entry.dir {
			var err error
			entry.digest, entry.size, err = readDataEntry(ctx, root, child, fi, maxDataMigrationBytes-inv.bytes, io.Discard)
			if err != nil {
				return false, err
			}
			inv.files++
			inv.bytes += entry.size
		}
		inv.entries = append(inv.entries, entry)
		return entry.dir, nil
	})
	if err != nil {
		return dataInventory{}, err
	}
	inv.digest = digestDataEntries(inv.entries)
	return inv, nil
}

// digestDataEntries hashes the sorted tree manifest. Timestamps are deliberately
// excluded: touching a file is not a content modification.
func digestDataEntries(entries []dataEntry) string {
	sort.Slice(entries, func(i, j int) bool { return entries[i].rel < entries[j].rel })
	list := sha256.New()
	for _, entry := range entries {
		_, _ = fmt.Fprintf(list, "%d:%s %t %d %s\n", len(entry.rel), entry.rel, entry.dir, entry.size, entry.digest)
	}
	return hex.EncodeToString(list.Sum(nil))
}

func workspaceDataRuntimeLock(rel string) bool {
	switch rel {
	case "patches/.lock", "cognition/cognition.lock", "memo/memo.lock", ".permissions.lock", "memory/.write.lock", "logs/.worklog.lock":
		return true
	default:
		return false
	}
}

type dataContextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r dataContextReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(b)
}

func readDataEntry(ctx context.Context, root *os.Root, name string, before fs.FileInfo, budget int64, out io.Writer) (string, int64, error) {
	if before.Size() < 0 || before.Size() > budget {
		return "", 0, ErrDataBudget
	}
	f, err := root.Open(name)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	open, err := f.Stat()
	if err != nil || !open.Mode().IsRegular() || !os.SameFile(before, open) {
		return "", 0, ErrDataChanged
	}
	digest := sha256.New()
	n, err := io.Copy(io.MultiWriter(digest, out), io.LimitReader(dataContextReader{ctx, f}, before.Size()+1))
	if err != nil {
		return "", 0, err
	}
	after, err := f.Stat()
	if err != nil || n != before.Size() || after.Size() != n || !after.ModTime().Equal(before.ModTime()) {
		return "", 0, ErrDataChanged
	}
	return hex.EncodeToString(digest.Sum(nil)), n, nil
}

func stageDataInventory(ctx context.Context, src, dst *os.Root, inv dataInventory) error {
	for _, entry := range inv.entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		rel := filepath.FromSlash(entry.rel)
		if entry.dir {
			if err := dst.Mkdir(rel, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
				return err
			}
			continue
		}
		if err := copyDataEntry(ctx, src, dst, rel, entry); err != nil {
			return err
		}
	}
	return nil
}

func copyDataEntry(ctx context.Context, src, dst *os.Root, rel string, entry dataEntry) error {
	info, err := src.Lstat(rel)
	if err != nil || !info.Mode().IsRegular() {
		return ErrDataChanged
	}
	f, err := dst.OpenFile(rel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	digest, bytes, readErr := readDataEntry(ctx, src, rel, info, entry.size, f)
	syncErr := f.Sync()
	closeErr := f.Close()
	if readErr != nil || syncErr != nil || closeErr != nil {
		return errors.Join(readErr, syncErr, closeErr)
	}
	if digest != entry.digest || bytes != entry.size {
		return ErrDataChanged
	}
	return nil
}

func sameInventory(a, b dataInventory) bool {
	return a.exists == b.exists && a.files == b.files && a.bytes == b.bytes && a.digest == b.digest
}
