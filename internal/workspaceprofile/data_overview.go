// On-demand workspace data inventory for the settings management surface.
// Nothing here runs at startup; the settings pane calls Overview explicitly.
package workspaceprofile

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type WorkspaceDataCategory struct {
	Key       string `json:"key"`
	Label     string `json:"label"`
	Files     int    `json:"files"`
	Bytes     int64  `json:"bytes"`
	Sensitive bool   `json:"sensitive,omitempty"`
}

type WorkspaceDataEntry struct {
	Key            string                  `json:"key"`
	Kind           string                  `json:"kind"`   // active | retired | backup | interrupted | unknown
	Status         string                  `json:"status"` // in_use | removed | backup | interrupted | unknown
	WorkspaceID    string                  `json:"workspaceId,omitempty"`
	Revision       int                     `json:"revision,omitempty"`
	WorkspaceName  string                  `json:"workspaceName,omitempty"`
	Location       string                  `json:"location,omitempty"` // project | app | backup | temp
	MajorPath      string                  `json:"majorPath,omitempty"`
	DataRoot       string                  `json:"dataRoot,omitempty"`
	ViewPath       string                  `json:"viewPath,omitempty"`
	Files          int                     `json:"files"`
	Bytes          int64                   `json:"bytes"`
	UpdatedAt      int64                   `json:"updatedAt,omitempty"`
	RetainedAt     int64                   `json:"retainedAt,omitempty"`
	Reason         string                  `json:"reason,omitempty"`
	Categories     []WorkspaceDataCategory `json:"categories,omitempty"`
	SensitiveCount int                     `json:"sensitiveCount"`
	Missing        bool                    `json:"missing,omitempty"`
	Approx         bool                    `json:"approx,omitempty"`
	Notice         string                  `json:"notice,omitempty"`
	ImportedTo     string                  `json:"importedTo,omitempty"`
	ImportedAt     int64                   `json:"importedAt,omitempty"`
	RelinkedTo     string                  `json:"relinkedTo,omitempty"`
	CanRestore     bool                    `json:"canRestore"`
	CanImport      bool                    `json:"canImport"`
	CanRelink      bool                    `json:"canRelink"`
	CanDelete      bool                    `json:"canDelete"`
}

type WorkspaceDataOverview struct {
	Entries     []WorkspaceDataEntry `json:"entries"`
	GeneratedAt int64                `json:"generatedAt"`
}

type overviewScan struct {
	exists    bool
	files     int
	bytes     int64
	updatedAt int64
	approx    bool
	unsafe    bool
	cats      []DataCategoryStat
	sensitive int
}

func scanDataOverview(path string) overviewScan {
	root, present, err := ordinaryDataRoot(path)
	if err != nil {
		return overviewScan{exists: true, unsafe: true}
	}
	if !present {
		return overviewScan{}
	}
	defer root.Close()
	out := overviewScan{exists: true}
	idx := map[string]int{}
	ctx := context.Background()
	err = walkDataTree(ctx, root, func(rel string, fi fs.FileInfo) (bool, error) {
		if strings.EqualFold(rel, "worktree") {
			return false, nil
		}
		if fi.Mode().Type() != os.ModeDir && !fi.Mode().IsRegular() {
			out.unsafe = true
			return false, nil
		}
		if fi.IsDir() {
			return true, nil
		}
		if workspaceDataRuntimeLock(rel) {
			return false, nil
		}
		out.files++
		out.bytes += fi.Size()
		if m := fi.ModTime().UnixMilli(); m > out.updatedAt {
			out.updatedAt = m
		}
		key, label, sensitive := classifyDataPath(rel)
		pos, ok := idx[key]
		if !ok {
			pos = len(out.cats)
			idx[key] = pos
			out.cats = append(out.cats, DataCategoryStat{Key: key, Label: label, Sensitive: sensitive})
		}
		out.cats[pos].Files++
		out.cats[pos].Bytes += fi.Size()
		if sensitive {
			out.sensitive++
		}
		return false, nil
	})
	if err != nil {
		if errors.Is(err, ErrDataBudget) {
			out.approx = true
		} else {
			out.unsafe = true
		}
	}
	sort.SliceStable(out.cats, func(i, j int) bool {
		if out.cats[i].Bytes != out.cats[j].Bytes {
			return out.cats[i].Bytes > out.cats[j].Bytes
		}
		return out.cats[i].Label < out.cats[j].Label
	})
	return out
}

func categoriesOf(cats []DataCategoryStat) []WorkspaceDataCategory {
	out := make([]WorkspaceDataCategory, 0, len(cats))
	for _, item := range cats {
		out = append(out, WorkspaceDataCategory{Key: item.Key, Label: item.Label, Files: item.Files, Bytes: item.Bytes, Sensitive: item.Sensitive})
	}
	return out
}

func applyOverviewScan(entry *WorkspaceDataEntry, scan overviewScan) {
	entry.Files, entry.Bytes = scan.files, scan.bytes
	entry.UpdatedAt = scan.updatedAt
	entry.Approx = scan.approx
	entry.Categories = categoriesOf(scan.cats)
	entry.SensitiveCount = scan.sensitive
	if scan.approx {
		entry.Notice = joinNotice(entry.Notice, "文件过多，统计为估算值")
	}
	if scan.unsafe {
		entry.Notice = joinNotice(entry.Notice, "目录包含链接或异常对象，未跟随")
	}
}

func joinNotice(base, extra string) string {
	if base == "" {
		return extra
	}
	return base + "；" + extra
}

// Overview lists every known workspace data area on demand. Active data is
// never deletable; unknown directories are listed read-only.
func (m *DataMigrator) Overview(ctx context.Context) (WorkspaceDataOverview, error) {
	if err := ctx.Err(); err != nil {
		return WorkspaceDataOverview{}, err
	}
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return WorkspaceDataOverview{}, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return WorkspaceDataOverview{}, err
	}
	out := WorkspaceDataOverview{Entries: []WorkspaceDataEntry{}, GeneratedAt: nowMillis()}
	seenRetired := map[string]bool{}
	activeIDs := map[string]bool{}
	knownRoots := map[string]bool{}

	// 1. Active workspaces.
	for _, profile := range catalog.Workspaces {
		activeIDs[profile.ID] = true
		major, ok := member(profile, profile.Major)
		if !ok {
			continue
		}
		roots, err := locationRoots(m.store.Root, major.Path, profile.ID, profile.WorkspaceDataLocation)
		entry := WorkspaceDataEntry{
			Key: "active:" + profile.ID, Kind: "active", Status: "in_use", WorkspaceID: profile.ID,
			Revision:      profile.Revision,
			WorkspaceName: profile.Name, Location: string(profile.WorkspaceDataLocation), MajorPath: major.Path,
			DataRoot: roots.WorkspaceDataRoot, ViewPath: roots.WorkspaceDataRoot,
			RetainedAt: 0, Notice: "",
		}
		if roots.Location == DataInProject {
			entry.Location = string(DataInProject)
		}
		if err != nil {
			entry.Missing, entry.Notice = true, "工作区数据位置不可用"
		} else {
			scan := scanDataOverview(roots.WorkspaceDataRoot)
			entry.Missing = !scan.exists
			applyOverviewScan(&entry, scan)
			knownRoots[localKey(roots.WorkspaceDataRoot)] = true
		}
		out.Entries = append(out.Entries, entry)
	}

	// 2. Retired data (catalog retired list plus history records lost from it).
	addRetired := func(id, name, majorPath string, removedAt int64, record *DataRecord) {
		if activeIDs[id] || seenRetired[id] {
			return
		}
		seenRetired[id] = true
		root := ""
		if record != nil && record.CurrentRoot != "" {
			root = record.CurrentRoot
		}
		expected, err := locationRoots(m.store.Root, filepath.Clean(pathOr(majorPath, m.store.Root)), id, DataInApp)
		if err == nil {
			root = expected.WorkspaceDataRoot
		}
		if root == "" {
			return
		}
		entry := WorkspaceDataEntry{
			Key: "retired:" + id, Kind: "retired", Status: "removed", WorkspaceID: id,
			WorkspaceName: name, Location: string(DataInApp), MajorPath: majorPath,
			DataRoot: root, ViewPath: root, RetainedAt: removedAt,
			CanRestore: true, CanImport: true, CanRelink: true, CanDelete: true,
		}
		if record != nil {
			entry.ImportedTo, entry.ImportedAt, entry.RelinkedTo = record.ImportedTo, record.ImportedAt, record.RelinkedTo
			if name == "" {
				entry.WorkspaceName = record.Name
			}
			if majorPath == "" {
				entry.MajorPath = record.MajorPath
			}
			if entry.RetainedAt == 0 {
				entry.RetainedAt = record.RemovedAt
			}
			if record.ImportedTo != "" || record.RelinkedTo != "" {
				entry.Notice = "数据已导入到新的工作区，来源副本仍保留"
			}
		}
		if entry.WorkspaceName == "" {
			entry.WorkspaceName = "已移除的工作区"
		}
		scan := scanDataOverview(root)
		entry.Missing = !scan.exists
		applyOverviewScan(&entry, scan)
		if entry.Missing {
			entry.CanRestore, entry.CanImport, entry.CanRelink = false, false, false
			entry.Notice = joinNotice(entry.Notice, "数据位置已不存在，可删除记录")
		}
		knownRoots[localKey(root)] = true
		out.Entries = append(out.Entries, entry)
	}
	for _, old := range catalog.RetiredDataLocations {
		var record *DataRecord
		if r := findDataRecord(&history, old.WorkspaceID); r != nil {
			record = r
		}
		name, removedAt := "", int64(0)
		if record != nil {
			name, removedAt = record.Name, record.RemovedAt
		}
		addRetired(old.WorkspaceID, name, old.ProjectRoot, removedAt, record)
	}
	for i := range history.Records {
		rec := &history.Records[i]
		if activeIDs[rec.WorkspaceID] || (!rec.Removed && rec.CurrentRoot == "") {
			continue
		}
		if !rec.Removed && rec.CurrentLocation != DataInApp && rec.CurrentLocation != DataInProject {
			continue
		}
		if !rec.Removed {
			// A history record whose profile is gone is treated as retired only
			// when the profile is actually absent from the catalog.
			continue
		}
		addRetired(rec.WorkspaceID, rec.Name, rec.MajorPath, rec.RemovedAt, rec)
	}

	// 3. Backups.
	for _, backup := range history.Backups {
		entry := WorkspaceDataEntry{
			Key: "backup:" + backup.ID, Kind: "backup", Status: "backup",
			WorkspaceID: backup.WorkspaceID, WorkspaceName: backup.WorkspaceName,
			Location: "backup", MajorPath: backup.MajorPath,
			RetainedAt: backup.CreatedAt, Reason: backup.Reason,
			CanRestore: true, CanImport: true, CanDelete: true,
		}
		backupDir, pathErr := m.store.backupPath(backup.ID)
		dataRoot, rootErr := m.store.backupDataRoot(backup.ID)
		if pathErr != nil || rootErr != nil {
			entry.Missing, entry.Notice = true, "备份记录无效"
			out.Entries = append(out.Entries, entry)
			continue
		}
		entry.DataRoot, entry.ViewPath = dataRoot, backupDir
		if entry.WorkspaceName == "" {
			entry.WorkspaceName = "工作区备份"
		}
		scan := scanDataOverview(dataRoot)
		entry.Missing = !scan.exists
		applyOverviewScan(&entry, scan)
		if entry.Missing {
			entry.CanRestore, entry.CanImport = false, false
			entry.Notice = joinNotice(entry.Notice, "备份目录已不存在，可删除记录")
		}
		out.Entries = append(out.Entries, entry)
	}

	// 4. Interrupted migrations.
	for _, migration := range history.Migrations {
		tempExists := false
		if migration.TempPath != "" {
			if _, err := os.Lstat(migration.TempPath); err == nil {
				tempExists = true
			}
		}
		pending := migration.State != "committed" && migration.State != "failed" && migration.State != "cleaned" && migration.State != ""
		if !pending && !tempExists {
			continue
		}
		view := migration.TempPath
		if view == "" || !tempExists {
			view = migration.ToRoot
		}
		entry := WorkspaceDataEntry{
			Key: "interrupted:" + migration.ID, Kind: "interrupted", Status: "interrupted",
			WorkspaceID: migration.WorkspaceID, WorkspaceName: migration.WorkspaceName,
			Location: "temp", DataRoot: view, ViewPath: view, RetainedAt: migration.StartedAt,
			Notice: "迁移未完成，可清理其临时数据后重新发起", CanDelete: tempExists,
		}
		if migration.WorkspaceName == "" {
			entry.WorkspaceName = "未完成的迁移"
		}
		if tempExists {
			scan := scanDataOverview(migration.TempPath)
			applyOverviewScan(&entry, scan)
		} else {
			entry.NoteMissing()
		}
		out.Entries = append(out.Entries, entry)
	}

	// 5. Unknown data directories under the app workspaces root.
	workspacesDir := filepath.Join(m.store.Root, "workspaces")
	if root, present, err := ordinaryDataRoot(workspacesDir); err == nil && present {
		_ = root.Close()
		if entries, err := os.ReadDir(workspacesDir); err == nil {
			for _, dir := range entries {
				if !dir.IsDir() || !validDataID(dir.Name()) {
					continue
				}
				if activeIDs[dir.Name()] || seenRetired[dir.Name()] {
					continue
				}
				dataRoot := filepath.Join(workspacesDir, dir.Name(), ".cadt")
				if _, err := os.Lstat(dataRoot); errors.Is(err, os.ErrNotExist) {
					continue
				}
				if knownRoots[localKey(dataRoot)] {
					continue
				}
				entry := WorkspaceDataEntry{
					Key: "unknown:" + dir.Name(), Kind: "unknown", Status: "unknown",
					WorkspaceID: dir.Name(), WorkspaceName: "来源不明的工作区数据",
					Location: string(DataInApp), DataRoot: dataRoot, ViewPath: dataRoot,
					Notice: "无法确认归属，不会自动清理或导入",
				}
				scan := scanDataOverview(dataRoot)
				entry.Missing = !scan.exists
				applyOverviewScan(&entry, scan)
				out.Entries = append(out.Entries, entry)
			}
		}
	}

	order := map[string]int{"active": 0, "retired": 1, "backup": 2, "interrupted": 3, "unknown": 4}
	sort.SliceStable(out.Entries, func(i, j int) bool {
		oi, oj := order[out.Entries[i].Kind], order[out.Entries[j].Kind]
		if oi != oj {
			return oi < oj
		}
		if out.Entries[i].UpdatedAt != out.Entries[j].UpdatedAt {
			return out.Entries[i].UpdatedAt > out.Entries[j].UpdatedAt
		}
		return out.Entries[i].Key < out.Entries[j].Key
	})
	return out, nil
}

func (e *WorkspaceDataEntry) NoteMissing() {
	e.Missing = true
	if e.Notice == "" {
		e.Notice = "临时数据已不存在，可清理记录"
	}
}

func pathOr(path, fallback string) string {
	if strings.TrimSpace(path) != "" {
		return path
	}
	return fallback
}
