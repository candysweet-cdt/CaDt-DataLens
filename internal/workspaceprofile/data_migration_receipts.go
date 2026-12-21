// Data-operation gates and append-only receipts use open directory handles.
// No lock file or journal is reopened through an unverified absolute path.
package workspaceprofile

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"sync"
)

// DataFileLease locks this exact open regular file. The caller closes it after
// release. Production supplies sessionlock.TryLockOpenFile via its host.
type DataFileLease func(file *os.File, exclusive bool) (func(), error)

func (m *DataMigrator) lockData(project dirIdentity, app dirIdentity, exclusive bool) (func(), error) {
	return m.lockDataKey(app, "project:"+localKey(project.canonical), exclusive)
}

// lockDataKey locks one named data gate in the application data root. It is
// used both for workspace migrations and for lifecycle operations on retired
// data or backups (which may outlive the project directory).
func (m *DataMigrator) lockDataKey(app dirIdentity, key string, exclusive bool) (func(), error) {
	if m.lockOpen == nil {
		return nil, ErrUnavailable
	}
	root, err := openBoundStorageRoot(app)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	dir, err := mkdirOrdinaryChild(root, dataGatesDir)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	sum := sha256.Sum256([]byte(key))
	file, err := openDataGate(dir, hex.EncodeToString(sum[:])+".lock")
	if err != nil {
		return nil, err
	}
	release, err := m.lockOpen(file, exclusive)
	if err != nil || release == nil {
		_ = file.Close()
		if err != nil {
			return nil, err
		}
		return nil, ErrUnavailable
	}
	return func() { release(); _ = file.Close() }, nil
}

func openDataGate(dir *os.Root, name string) (*os.File, error) {
	for attempt := 0; attempt < 2; attempt++ {
		before, err := dir.Lstat(name)
		flags := os.O_RDWR
		if errors.Is(err, os.ErrNotExist) {
			flags |= os.O_CREATE | os.O_EXCL
		} else if err != nil {
			return nil, err
		} else if !before.Mode().IsRegular() {
			return nil, ErrDataUnsafe
		}
		file, err := dir.OpenFile(name, flags, 0o600)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				continue
			}
			return nil, err
		}
		actual, err := file.Stat()
		present, checkErr := dir.Lstat(name)
		if err != nil || checkErr != nil || !present.Mode().IsRegular() ||
			!os.SameFile(actual, present) || (before != nil && !os.SameFile(before, actual)) {
			_ = file.Close()
			return nil, ErrDataChanged
		}
		return file, nil
	}
	return nil, ErrDataBusy
}

func openMoveJournal(app dirIdentity) (*os.Root, error) {
	root, err := openBoundStorageRoot(app)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return mkdirOrdinaryChild(root, ".workspace-data-moves")
}

func recordMoveJournal(root *os.Root, payload dataMoveJournal) error {
	buf, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	file, err := root.OpenFile(payload.Ticket+"."+payload.State+".json", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, writeErr := file.Write(append(buf, '\n'))
	return errors.Join(writeErr, file.Sync(), file.Close())
}

type dataCommitPermit struct {
	mu      sync.Mutex
	started bool
	stop    context.CancelFunc
}

func (p *dataCommitPermit) cancel() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.started {
		return false
	}
	p.stop()
	return true
}

// Called under the profile writer lock, immediately before recording the CAS.
// A later Cancel reports that commitment has started instead of promising to
// abort a write whose outcome will be determined by the atomic profile save.
func (p *dataCommitPermit) start(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	p.started = true
	return nil
}
