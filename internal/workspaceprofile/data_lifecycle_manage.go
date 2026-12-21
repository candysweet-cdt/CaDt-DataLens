// Discovery of retired data for the creation flow and lifecycle deletion.
// Discovery is read-only; deletion only touches a verified retired/backup/temp
// entry and never active workspace data.
package workspaceprofile

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type RetiredDataCandidate struct {
	WorkspaceID    string                  `json:"workspaceId"`
	WorkspaceName  string                  `json:"workspaceName,omitempty"`
	MajorPath      string                  `json:"majorPath"`
	Location       DataLocation            `json:"location"`
	DataRoot       string                  `json:"dataRoot"`
	Files          int                     `json:"files"`
	Bytes          int64                   `json:"bytes"`
	UpdatedAt      int64                   `json:"updatedAt,omitempty"`
	RetainedAt     int64                   `json:"retainedAt,omitempty"`
	Categories     []WorkspaceDataCategory `json:"categories,omitempty"`
	SensitiveCount int                     `json:"sensitiveCount"`
	Notice         string                  `json:"notice,omitempty"`
}

type DataDeleteResult struct {
	Key        string `json:"key"`
	FreedFiles int    `json:"freedFiles"`
	FreedBytes int64  `json:"freedBytes"`
	Message    string `json:"message"`
}

// DiscoverData looks for preserved external data belonging to the exact
// project path. It never matches by folder name and never writes anything.
func (m *DataMigrator) DiscoverData(ctx context.Context, projectPath string) ([]RetiredDataCandidate, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(projectPath) {
		return nil, ErrInvalid
	}
	projectPath = filepath.Clean(projectPath)
	physical, err := inspectDir(projectPath)
	if err != nil {
		return nil, err
	}
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return nil, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return nil, err
	}
	keys := map[string]bool{localKey(projectPath): true, localKey(physical.canonical): true}
	for _, profile := range catalog.Workspaces {
		major, found := member(profile, profile.Major)
		if !found {
			continue
		}
		if keys[localKey(major.Path)] {
			return []RetiredDataCandidate{}, nil
		}
		if other, err := inspectDir(major.Path); err == nil && localKey(other.canonical) == localKey(physical.canonical) {
			return []RetiredDataCandidate{}, nil
		}
	}
	ids := map[string]bool{}
	for _, old := range catalog.RetiredDataLocations {
		if keys[localKey(old.ProjectRoot)] {
			ids[old.WorkspaceID] = true
			continue
		}
		if other, err := inspectDir(old.ProjectRoot); err == nil && keys[localKey(other.canonical)] {
			ids[old.WorkspaceID] = true
		}
	}
	for i := range history.Records {
		record := &history.Records[i]
		if !record.Removed || record.MajorPath == "" {
			continue
		}
		if keys[localKey(record.MajorPath)] {
			ids[record.WorkspaceID] = true
			continue
		}
		if other, err := inspectDir(record.MajorPath); err == nil && keys[localKey(other.canonical)] {
			ids[record.WorkspaceID] = true
		}
	}
	out := []RetiredDataCandidate{}
	for id := range ids {
		info, err := m.lifecycleSource(catalog, &history, "retired", id)
		if err != nil {
			if errors.Is(err, ErrDataMissing) {
				continue
			}
			continue
		}
		root := info.Root
		scan := scanDataOverview(root)
		if !scan.exists {
			continue
		}
		record := info.Record
		name := info.Name
		if name == "" && record != nil {
			name = record.Name
		}
		if name == "" {
			name = "已移除的工作区"
		}
		majorPath := info.MajorPath
		if majorPath == "" && record != nil {
			majorPath = record.MajorPath
		}
		candidate := RetiredDataCandidate{
			WorkspaceID: id, WorkspaceName: name, MajorPath: majorPath,
			Location: DataInApp, DataRoot: root,
			Files: scan.files, Bytes: scan.bytes, UpdatedAt: scan.updatedAt,
			Categories: categoriesOf(scan.cats), SensitiveCount: scan.sensitive,
		}
		if record != nil {
			candidate.RetainedAt = record.RemovedAt
		}
		if scan.sensitive > 0 {
			candidate.Notice = "恢复时不会自动导入权限规则、技能等敏感配置"
		}
		out = append(out, candidate)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].WorkspaceID < out[j].WorkspaceID
	})
	return out, nil
}

// DeleteData removes one explicitly selected retired/backup/interrupted data
// entry. Active and unknown entries are always refused.
func (m *DataMigrator) DeleteData(ctx context.Context, key string) (DataDeleteResult, error) {
	if err := ctx.Err(); err != nil {
		return DataDeleteResult{}, err
	}
	kind, id, ok := strings.Cut(strings.TrimSpace(key), ":")
	if !ok || id == "" {
		return DataDeleteResult{}, ErrInvalid
	}
	app, err := inspectDir(m.store.Root)
	if err != nil {
		return DataDeleteResult{}, err
	}
	switch kind {
	case "backup":
		if !validBackupID(id) {
			return DataDeleteResult{}, ErrInvalid
		}
		release, err := m.lockDataKey(app, "backup:"+id, true)
		if err != nil {
			return DataDeleteResult{}, err
		}
		defer release()
		return m.deleteBackup(ctx, id)
	case "retired":
		if !validDataID(id) {
			return DataDeleteResult{}, ErrInvalid
		}
		release, err := m.lockDataKey(app, "retired:"+id, true)
		if err != nil {
			return DataDeleteResult{}, err
		}
		defer release()
		return m.deleteRetired(ctx, id)
	case "interrupted":
		release, err := m.lockDataKey(app, "interrupted:"+id, true)
		if err != nil {
			return DataDeleteResult{}, err
		}
		defer release()
		return m.deleteInterrupted(ctx, id)
	case "active":
		return DataDeleteResult{}, errors.New("当前使用中的工作区数据不能在此删除")
	case "unknown":
		return DataDeleteResult{}, errors.New("来源不明的数据不能删除，请先确认归属")
	default:
		return DataDeleteResult{}, ErrInvalid
	}
}

func (m *DataMigrator) deleteBackup(ctx context.Context, id string) (DataDeleteResult, error) {
	history, err := m.store.loadHistory()
	if err != nil {
		return DataDeleteResult{}, err
	}
	record := findBackupRecord(&history, id)
	if record == nil {
		return DataDeleteResult{}, ErrDataMissing
	}
	dataRoot, err := m.store.backupDataRoot(id)
	if err != nil {
		return DataDeleteResult{}, err
	}
	scan := scanDataOverview(dataRoot)
	if err := ctx.Err(); err != nil {
		return DataDeleteResult{}, err
	}
	app, present, err := ordinaryDataRoot(m.store.Root)
	if err != nil || !present {
		return DataDeleteResult{}, ErrUnavailable
	}
	if backups, openErr := openOrdinaryChild(app, dataBackupsDir); openErr == nil {
		_ = backups.RemoveAll(id)
		_ = backups.Close()
	}
	_ = app.Close()
	if err := m.store.updateHistory(func(state *DataHistory) (bool, error) {
		if findBackupRecord(state, id) == nil {
			return false, ErrDataChanged
		}
		removeBackupRecord(state, id)
		return true, nil
	}); err != nil {
		return DataDeleteResult{}, err
	}
	message := "已删除历史备份"
	if !scan.exists {
		message = "备份目录已不存在，已从列表移除记录"
	}
	return DataDeleteResult{Key: "backup:" + id, FreedFiles: scan.files, FreedBytes: scan.bytes, Message: message}, nil
}

func (m *DataMigrator) deleteRetired(ctx context.Context, id string) (DataDeleteResult, error) {
	catalogState, err := m.store.loadStorageCatalog()
	if err != nil {
		return DataDeleteResult{}, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return DataDeleteResult{}, err
	}
	for _, profile := range catalogState.Workspaces {
		if profile.ID == id {
			return DataDeleteResult{}, errors.New("该工作区仍在使用中，不能删除其数据")
		}
	}
	root := filepath.Join(m.store.Root, "workspaces", id, ".cadt")
	for _, profile := range catalogState.Workspaces {
		major, found := member(profile, profile.Major)
		if !found {
			continue
		}
		roots, rootErr := locationRoots(m.store.Root, major.Path, profile.ID, profile.WorkspaceDataLocation)
		if rootErr == nil && localKey(roots.WorkspaceDataRoot) == localKey(root) {
			return DataDeleteResult{}, errors.New("该路径属于当前使用中的工作区，拒绝删除")
		}
	}
	knownCatalog := false
	for _, old := range catalogState.RetiredDataLocations {
		if old.WorkspaceID == id {
			knownCatalog = true
		}
	}
	record := findDataRecord(&history, id)
	if record != nil && record.CurrentRoot != "" && localKey(record.CurrentRoot) != localKey(root) {
		return DataDeleteResult{}, ErrDataUnsafe
	}
	if !knownCatalog && record == nil {
		return DataDeleteResult{}, ErrDataChanged
	}
	scan := scanDataOverview(root)
	if err := ctx.Err(); err != nil {
		return DataDeleteResult{}, err
	}
	container := filepath.Join(m.store.Root, "workspaces", id)
	if dir, present, openErr := ordinaryDataRoot(container); openErr == nil && present {
		if info, statErr := dir.Lstat(".cadt"); statErr == nil {
			if info.Mode().Type() != os.ModeDir {
				_ = dir.Close()
				return DataDeleteResult{}, ErrDataUnsafe
			}
			if err := dir.RemoveAll(".cadt"); err != nil {
				_ = dir.Close()
				return DataDeleteResult{}, err
			}
		}
		_ = dir.Close()
		if workspaces, present, wsErr := ordinaryDataRoot(filepath.Join(m.store.Root, "workspaces")); wsErr == nil && present {
			if err := workspaces.Remove(id); err != nil {
				// 容器内若还有未知文件则保留容器，绝不递归删除未知内容。
				_ = err
			}
			_ = workspaces.Close()
		}
	}
	if err := m.store.update(func(state *catalog) (bool, error) {
		kept := state.RetiredDataLocations[:0]
		removed := false
		for _, old := range state.RetiredDataLocations {
			if old.WorkspaceID == id {
				removed = true
				continue
			}
			kept = append(kept, old)
		}
		state.RetiredDataLocations = kept
		return removed, nil
	}); err != nil {
		return DataDeleteResult{}, err
	}
	if err := m.store.updateHistory(func(state *DataHistory) (bool, error) {
		for i := range state.Records {
			if state.Records[i].WorkspaceID == id {
				state.Records = append(state.Records[:i], state.Records[i+1:]...)
				return true, nil
			}
		}
		return false, nil
	}); err != nil {
		return DataDeleteResult{}, err
	}
	message := "已删除已移除工作区保留的数据"
	if !scan.exists {
		message = "数据目录已不存在，已移除记录"
	}
	return DataDeleteResult{Key: "retired:" + id, FreedFiles: scan.files, FreedBytes: scan.bytes, Message: message}, nil
}

func (m *DataMigrator) deleteInterrupted(ctx context.Context, id string) (DataDeleteResult, error) {
	history, err := m.store.loadHistory()
	if err != nil {
		return DataDeleteResult{}, err
	}
	found := false
	var target MigrationRecord
	for _, migration := range history.Migrations {
		if migration.ID == id {
			found = true
			target = migration
			break
		}
	}
	if !found {
		return DataDeleteResult{}, ErrDataMissing
	}
	result := DataDeleteResult{Key: "interrupted:" + id}
	if target.TempPath != "" {
		parent := filepath.Dir(target.TempPath)
		base := filepath.Base(target.TempPath)
		if base != ".cadt-incoming-"+id || target.ToRoot == "" || localKey(filepath.Dir(target.ToRoot)) != localKey(parent) {
			return DataDeleteResult{}, ErrDataUnsafe
		}
		scan := scanDataOverview(target.TempPath)
		if err := ctx.Err(); err != nil {
			return DataDeleteResult{}, err
		}
		if directory, present, openErr := ordinaryDataRoot(parent); openErr == nil && present {
			if err := directory.RemoveAll(base); err != nil {
				_ = directory.Close()
				return DataDeleteResult{}, err
			}
			_ = directory.Close()
		}
		result.FreedFiles, result.FreedBytes = scan.files, scan.bytes
	}
	if err := m.store.updateHistory(func(state *DataHistory) (bool, error) {
		for i := range state.Migrations {
			if state.Migrations[i].ID == id {
				state.Migrations[i].State = "cleaned"
				state.Migrations[i].TempPath = ""
				state.Migrations[i].FinishedAt = nowMillis()
				return true, nil
			}
		}
		return false, ErrDataChanged
	}); err != nil {
		return DataDeleteResult{}, err
	}
	result.Message = "已清理未完成迁移留下的临时数据"
	return result, nil
}
