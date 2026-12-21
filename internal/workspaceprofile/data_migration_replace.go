// Transactional replacement of a workspace data root and controlled backup
// creation. The backup always lives under the application data directory so no
// .cadt-old / .cadt-backup copies ever accumulate inside user projects.
package workspaceprofile

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

func (m *DataMigrator) maybeFail(stage string) error {
	if m.testFail == nil {
		return nil
	}
	return m.testFail(stage)
}

func classifyDataTarget(profile Profile, targetRoot string, source, target dataInventory,
	record *DataRecord, history *DataHistory, catalog catalog, appRoot string) (string, string, int64) {
	major, ok := member(profile, profile.Major)
	if !ok {
		return "unknown", "工作区配置缺少主目录", 0
	}
	if !target.exists {
		return "ready", "", 0
	}
	// Ownership checks come before content checks: an identical directory that
	// belongs to another workspace must never be adopted as this workspace's
	// active data (that would give two workspaces one live write target).
	for _, other := range catalog.Workspaces {
		if other.ID == profile.ID {
			continue
		}
		otherMajor, found := member(other, other.Major)
		if !found {
			continue
		}
		roots, err := locationRoots(appRoot, otherMajor.Path, other.ID, other.WorkspaceDataLocation)
		if err == nil && localKey(roots.WorkspaceDataRoot) == localKey(targetRoot) {
			return "foreign", "目标位置属于其他工作区「" + other.Name + "」的数据，不能覆盖", 0
		}
	}
	for _, retired := range catalog.RetiredDataLocations {
		if retired.WorkspaceID == profile.ID {
			continue
		}
		roots, err := locationRoots(appRoot, retired.ProjectRoot, retired.WorkspaceID, DataInApp)
		if err == nil && localKey(roots.WorkspaceDataRoot) == localKey(targetRoot) {
			return "foreign", "目标位置属于其他已移除工作区的数据，不能覆盖", 0
		}
	}
	if history != nil {
		for i := range history.Records {
			other := &history.Records[i]
			if other.WorkspaceID == profile.ID {
				continue
			}
			match := localKey(other.CurrentRoot) == localKey(targetRoot)
			if !match && other.Retained != nil {
				match = localKey(other.Retained.Root) == localKey(targetRoot)
			}
			if !match {
				continue
			}
			if other.MajorPath != "" && localKey(other.MajorPath) != localKey(major.Path) {
				return "foreign", "目标位置属于其他工作区的历史数据", 0
			}
			return "unknown", "目标位置有来源不明的历史数据，无法确认属于当前工作区", 0
		}
	}
	if isEmptyDataInventory(target) {
		return "empty", "", 0
	}
	if sameInventory(source, target) {
		return "identical", "", 0
	}
	if isTransientDataInventory(target) {
		return "transient", "目标位置只有上次留下的临时文件，将先备份再替换", 0
	}
	if record != nil && record.Retained != nil && record.Retained.WorkspaceID == profile.ID &&
		localKey(record.Retained.Root) == localKey(targetRoot) {
		if record.Retained.Summary.sameData(summaryOfInventory(target)) {
			return "retained", "目标位置是上次迁移保留的旧副本，自迁移后未发生修改", record.Retained.CapturedAt
		}
		return "conflict", "目标位置包含迁移后被修改的数据", record.Retained.CapturedAt
	}
	return "unknown", "目标位置已有数据，无法确认它属于当前工作区", 0
}

// createDataBackup copies inv into a new controlled backup directory and
// records it in the history ledger before returning. A failure leaves no
// partially written backup behind.
func (m *DataMigrator) createDataBackup(ctx context.Context, workspaceID, workspaceName, majorPath string,
	sourceLocation DataLocation, sourceRoot string, inv dataInventory, reason string) (BackupRecord, error) {
	if err := ctx.Err(); err != nil {
		return BackupRecord{}, err
	}
	app, present, err := ordinaryDataRoot(m.store.Root)
	if err != nil || !present {
		return BackupRecord{}, ErrUnavailable
	}
	defer app.Close()
	backups, err := mkdirOrdinaryChild(app, dataBackupsDir)
	if err != nil {
		return BackupRecord{}, err
	}
	defer backups.Close()
	backupID := mint("bk-")
	if err := backups.Mkdir(backupID, 0o700); err != nil {
		return BackupRecord{}, err
	}
	dir, err := openOrdinaryChild(backups, backupID)
	if err != nil {
		_ = backups.RemoveAll(backupID)
		return BackupRecord{}, err
	}
	cleanup := func() {
		_ = dir.Close()
		_ = backups.RemoveAll(backupID)
	}
	if err := dir.Mkdir("data", 0o700); err != nil {
		cleanup()
		return BackupRecord{}, err
	}
	dataRoot, err := openOrdinaryChild(dir, "data")
	if err != nil {
		cleanup()
		return BackupRecord{}, err
	}
	source, exists, err := ordinaryDataRoot(sourceRoot)
	if err != nil || !exists {
		_ = dataRoot.Close()
		cleanup()
		if err == nil {
			err = ErrDataChanged
		}
		return BackupRecord{}, err
	}
	copyErr := stageDataInventory(ctx, source, dataRoot, inv)
	_ = source.Close()
	actual, verifyErr := inventoryDataAt(ctx, dataRoot)
	closeErr := dataRoot.Close()
	if err := errors.Join(copyErr, verifyErr, closeErr); err != nil {
		cleanup()
		return BackupRecord{}, err
	}
	if !sameInventory(actual, inv) {
		cleanup()
		return BackupRecord{}, ErrDataChanged
	}
	if err := m.maybeFail("backup-created"); err != nil {
		cleanup()
		return BackupRecord{}, err
	}
	record := BackupRecord{
		ID: backupID, WorkspaceID: workspaceID, WorkspaceName: workspaceName, Reason: reason,
		CreatedAt: nowMillis(), SourceLocation: sourceLocation, SourceRoot: sourceRoot,
		MajorPath: majorPath, Files: inv.files, Bytes: inv.bytes, Digest: inv.digest,
	}
	meta, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		cleanup()
		return BackupRecord{}, err
	}
	if err := dir.WriteFile("meta.json", append(meta, '\n'), 0o600); err != nil {
		cleanup()
		return BackupRecord{}, err
	}
	if err := dir.Close(); err != nil {
		_ = backups.RemoveAll(backupID)
		return BackupRecord{}, err
	}
	if err := m.store.updateHistory(func(state *DataHistory) (bool, error) {
		upsertBackupRecord(state, record)
		return true, nil
	}); err != nil {
		_ = backups.RemoveAll(backupID)
		return BackupRecord{}, err
	}
	return record, nil
}

// discardDataBackup removes a backup that was created for a failed operation
// whose rollback succeeded. The caller is responsible for checking that the
// backup is no longer needed.
func (m *DataMigrator) discardDataBackup(backupID string) {
	if !validBackupID(backupID) {
		return
	}
	app, present, err := ordinaryDataRoot(m.store.Root)
	if err == nil && present {
		if backups, openErr := openOrdinaryChild(app, dataBackupsDir); openErr == nil {
			_ = backups.RemoveAll(backupID)
			_ = backups.Close()
		}
		_ = app.Close()
	}
	_ = m.store.updateHistory(func(state *DataHistory) (bool, error) {
		return removeBackupRecord(state, backupID), nil
	})
}

// swapTargetWithCommit publishes a copy of source (or an intentionally empty
// target) in place of the existing target directory, runs commit while the
// target parent handle is still pinned, and rolls back to the previous target
// directory if commit fails. When targetExisted is false the caller should use
// the ordinary publish path instead; this helper is for replacement/removal.
func (m *DataMigrator) swapTargetWithCommit(ctx context.Context, ticket string, dst, src DataRoots,
	from dataInventory, targetExisted bool, beforeCommit func() error, commit func() (Profile, error)) (Profile, error) {
	if filepath.Base(dst.WorkspaceDataRoot) != ".cadt" {
		return Profile{}, ErrDataUnsafe
	}
	target, err := m.dataTargetParent(dst)
	if err != nil {
		return Profile{}, err
	}
	defer target.Close()
	temporary := ".cadt-incoming-" + ticket
	previous := ".cadt-previous-" + ticket
	if _, err := target.Lstat(temporary); !errors.Is(err, os.ErrNotExist) {
		return Profile{}, ErrDataCollision
	}
	if _, err := target.Lstat(previous); !errors.Is(err, os.ErrNotExist) {
		return Profile{}, ErrDataCollision
	}
	staged := false
	if from.exists && len(from.entries) > 0 {
		source, present, err := ordinaryDataRoot(src.WorkspaceDataRoot)
		if err != nil || !present {
			if err == nil {
				err = ErrDataChanged
			}
			return Profile{}, err
		}
		defer source.Close()
		if err := target.Mkdir(temporary, 0o700); err != nil {
			return Profile{}, err
		}
		staged = true
		stage, err := openOrdinaryChild(target, temporary)
		if err != nil {
			_ = target.RemoveAll(temporary)
			return Profile{}, err
		}
		copyErr := stageDataInventory(ctx, source, stage, from)
		actual, checkErr := inventoryDataAt(ctx, stage)
		closeErr := stage.Close()
		if err := errors.Join(copyErr, checkErr, closeErr); err != nil {
			_ = target.RemoveAll(temporary)
			return Profile{}, err
		}
		if !sameInventory(actual, from) {
			_ = target.RemoveAll(temporary)
			return Profile{}, ErrDataChanged
		}
	}
	if err := ctx.Err(); err != nil {
		if staged {
			_ = target.RemoveAll(temporary)
		}
		return Profile{}, err
	}
	if err := m.maybeFail("before-target-rename"); err != nil {
		if staged {
			_ = target.RemoveAll(temporary)
		}
		return Profile{}, err
	}
	renamedPrevious := false
	if targetExisted {
		info, err := target.Lstat(".cadt")
		if err != nil || info.Mode().Type() != os.ModeDir {
			if staged {
				_ = target.RemoveAll(temporary)
			}
			if err == nil {
				err = ErrDataUnsafe
			}
			return Profile{}, err
		}
		if err := target.Rename(".cadt", previous); err != nil {
			if staged {
				_ = target.RemoveAll(temporary)
			}
			return Profile{}, err
		}
		renamedPrevious = true
	} else if _, err := target.Lstat(".cadt"); !errors.Is(err, os.ErrNotExist) {
		if staged {
			_ = target.RemoveAll(temporary)
		}
		return Profile{}, ErrDataCollision
	}
	published := false
	if from.exists && len(from.entries) > 0 {
		if err := target.Rename(temporary, ".cadt"); err != nil {
			if renamedPrevious {
				_ = target.Rename(previous, ".cadt")
			}
			return Profile{}, err
		}
		published = true
		staged = false
	}
	verifyErr := func() error {
		actual, err := inventoryData(ctx, dst.WorkspaceDataRoot)
		if err != nil {
			return err
		}
		if from.exists && len(from.entries) > 0 {
			if !sameInventory(actual, from) {
				return ErrDataChanged
			}
		} else if actual.exists && actual.files > 0 {
			return ErrDataChanged
		}
		return nil
	}()
	if verifyErr == nil {
		verifyErr = m.maybeFail("after-publish")
	}
	if verifyErr == nil && beforeCommit != nil {
		verifyErr = beforeCommit()
	}
	var saved Profile
	if verifyErr == nil {
		saved, verifyErr = commit()
	}
	if verifyErr == nil {
		if renamedPrevious {
			if err := target.RemoveAll(previous); err != nil {
				// The replacement and profile commit are already authoritative;
				// a leftover sibling is reported by the interrupted list if the
				// process crashes before the next cleanup attempt.
				_ = err
			}
		}
		return saved, nil
	}
	// Roll back to the previous target state. The caller still has the source
	// copy and (when the target had files) a controlled backup.
	rollbackFailed := false
	if published {
		failed := ".cadt-failed-" + ticket
		if err := target.Rename(".cadt", failed); err != nil {
			rollbackFailed = true
		} else if err := target.RemoveAll(failed); err != nil {
			rollbackFailed = true
		}
	}
	if staged {
		if err := target.RemoveAll(temporary); err != nil {
			rollbackFailed = true
		}
	}
	if renamedPrevious {
		if err := target.Rename(previous, ".cadt"); err != nil {
			rollbackFailed = true
		}
	}
	if rollbackFailed {
		return Profile{}, errors.Join(verifyErr, ErrDataChanged)
	}
	return Profile{}, verifyErr
}

func summarizeForHistory(inv dataInventory) DataSummary { return summaryOfInventory(inv) }
