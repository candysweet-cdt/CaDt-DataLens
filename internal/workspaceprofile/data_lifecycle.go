// Workspace data lifecycle: controlled import/restore into active workspaces,
// restoring retired data into a brand-new profile, and relinking a moved
// project. Sensitive trust files are never imported automatically.
package workspaceprofile

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type DataImportPreview struct {
	Ticket            string            `json:"ticket"`
	SourceKind        string            `json:"sourceKind"`
	SourceID          string            `json:"sourceId"`
	SourceName        string            `json:"sourceName,omitempty"`
	TargetWorkspaceID string            `json:"targetWorkspaceId,omitempty"`
	TargetRevision    int               `json:"targetRevision,omitempty"`
	TargetName        string            `json:"targetName,omitempty"`
	From              string            `json:"from"`
	To                string            `json:"to"`
	Files             int               `json:"files"`
	Bytes             int64             `json:"bytes"`
	Source            DataSummary       `json:"source"`
	Target            DataSummary       `json:"target"`
	TargetFiles       int               `json:"targetFiles"`
	TargetBytes       int64             `json:"targetBytes"`
	Skipped           []DataSkippedPath `json:"skipped,omitempty"`
	SkippedCount      int               `json:"skippedCount"`
	NeedsBackup       bool              `json:"needsBackup"`
	Conflict          *DataConflictInfo `json:"conflict,omitempty"`
	Notice            string            `json:"notice,omitempty"`
	ReservedID        string            `json:"reservedId,omitempty"`
	Relink            bool              `json:"relink,omitempty"`
	SourceLocation    string            `json:"sourceLocation,omitempty"`
	TargetLocation    string            `json:"targetLocation,omitempty"`
}

type DataImportResult struct {
	Profile      Profile           `json:"profile"`
	BackupID     string            `json:"backupId,omitempty"`
	Files        int               `json:"files"`
	Bytes        int64             `json:"bytes"`
	Skipped      []DataSkippedPath `json:"skipped,omitempty"`
	SkippedCount int               `json:"skippedCount"`
	TargetRoot   string            `json:"targetRoot"`
	Notice       string            `json:"notice,omitempty"`
}

type sourceDataInfo struct {
	Kind         string
	ID           string
	WorkspaceID  string
	Name         string
	MajorPath    string
	Location     DataLocation
	Root         string
	Record       *DataRecord
	Backup       *BackupRecord
	RetiredEntry bool
}

type pendingDataLifecycle struct {
	owner      string
	until      time.Time
	kind       string // import | restore
	sourceKind string
	sourceID   string
	source     sourceDataInfo
	sourceInv  dataInventory
	targetID   string
	targetRev  int
	targetName string

	targetLocation  DataLocation
	targetRoot      string
	targetMajorPath string
	targetInv       dataInventory
	importInv       dataInventory
	preserveInv     dataInventory
	expectedInv     dataInventory
	skipped         []DataSkippedPath
	skippedCount    int
	mode            string
	relink          bool
	reservedID      string
	draft           SaveRequest
	major           dirIdentity
	app             dirIdentity
	notice          string
}

func (m *DataMigrator) lifecycleSource(catalog catalog, history *DataHistory, kind, id string) (sourceDataInfo, error) {
	switch kind {
	case "retired":
		if !validDataID(id) {
			return sourceDataInfo{}, ErrInvalid
		}
		for _, profile := range catalog.Workspaces {
			if profile.ID == id {
				return sourceDataInfo{}, ErrConflict
			}
		}
		info := sourceDataInfo{Kind: kind, ID: id, WorkspaceID: id, Location: DataInApp}
		if record := findDataRecord(history, id); record != nil {
			copied := *record
			info.Record = &copied
			info.Name, info.MajorPath = record.Name, record.MajorPath
		}
		for _, old := range catalog.RetiredDataLocations {
			if old.WorkspaceID == id {
				info.RetiredEntry = true
				if info.MajorPath == "" {
					info.MajorPath = old.ProjectRoot
				}
				break
			}
		}
		if info.Record == nil && !info.RetiredEntry {
			return sourceDataInfo{}, ErrDataMissing
		}
		if info.MajorPath == "" {
			return sourceDataInfo{}, ErrUnavailable
		}
		roots, err := locationRoots(m.store.Root, info.MajorPath, id, DataInApp)
		if err != nil {
			return sourceDataInfo{}, err
		}
		info.Root = roots.WorkspaceDataRoot
		if root, present, err := ordinaryDataRoot(info.Root); err != nil || !present {
			if root != nil {
				_ = root.Close()
			}
			return sourceDataInfo{}, ErrDataMissing
		} else {
			_ = root.Close()
		}
		if info.Name == "" {
			info.Name = "已移除的工作区"
		}
		return info, nil
	case "backup":
		if !validBackupID(id) {
			return sourceDataInfo{}, ErrInvalid
		}
		record := findBackupRecord(history, id)
		if record == nil {
			return sourceDataInfo{}, ErrDataMissing
		}
		root, err := m.store.backupDataRoot(id)
		if err != nil {
			return sourceDataInfo{}, err
		}
		if opened, present, err := ordinaryDataRoot(root); err != nil || !present {
			if opened != nil {
				_ = opened.Close()
			}
			return sourceDataInfo{}, ErrDataMissing
		} else {
			_ = opened.Close()
		}
		copied := *record
		return sourceDataInfo{Kind: kind, ID: id, WorkspaceID: record.WorkspaceID, Name: record.WorkspaceName,
			MajorPath: record.MajorPath, Location: "backup", Root: root, Backup: &copied}, nil
	default:
		return sourceDataInfo{}, ErrInvalid
	}
}

func buildImportSet(sourceInv, targetInv dataInventory, mode string) (dataInventory, dataInventory, dataInventory, []DataSkippedPath, int) {
	importInv, skippedCount, skipped := filterDataInventory(sourceInv, func(rel string) (bool, string) {
		return importSkipPath(rel, mode)
	})
	preserveInv, _, _ := filterDataInventory(targetInv, func(rel string) (bool, string) {
		return !isSensitiveDataPath(rel), ""
	})
	expected := combineDataInventories(importInv, preserveInv)
	return importInv, preserveInv, expected, skipped, skippedCount
}

func importNotice(skippedCount int, preserveInv dataInventory, relink bool) string {
	parts := []string{}
	if skippedCount > 0 {
		parts = append(parts, "有 "+itoa(skippedCount)+" 个敏感或不可重定位项未自动导入，原数据仍保留在来源位置")
	}
	if preserveInv.files > 0 {
		parts = append(parts, "当前工作区已有的权限/技能等敏感配置保持不变")
	}
	if relink {
		parts = append(parts, "旧补丁与隔离工作树未随项目目录重定位")
	}
	return strings.Join(parts, "；")
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	buf := [24]byte{}
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func (m *DataMigrator) storeLifecycleTicket(owner string, p pendingDataLifecycle) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.imports == nil {
		m.imports = map[string]pendingDataLifecycle{}
	}
	now := m.now()
	for key, item := range m.imports {
		if !now.Before(item.until) {
			delete(m.imports, key)
		}
	}
	if len(m.imports)+len(m.tickets) >= maxDataProposals {
		return "", ErrDataBusy
	}
	p.owner = owner
	p.until = now.Add(dataTicketTTL)
	ticket := mint("di-")
	m.imports[ticket] = p
	return ticket, nil
}

func (m *DataMigrator) lockLifecycleSource(p pendingDataLifecycle) (func(), error) {
	key := ""
	switch p.sourceKind {
	case "backup":
		key = "backup:" + p.sourceID
	case "retired":
		key = "retired:" + p.source.WorkspaceID
	}
	if key == "" {
		return func() {}, nil
	}
	return m.lockDataKey(p.app, key, true)
}

func (m *DataMigrator) claimLifecycle(owner, ticket string) (pendingDataLifecycle, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.imports[ticket]
	if !ok || p.owner != owner {
		return pendingDataLifecycle{}, false
	}
	delete(m.imports, ticket)
	return p, m.now().Before(p.until)
}

// PrepareImport validates an import/restore into an existing active workspace
// and returns a read-only proposal bound to the source, target and manifests.
func (m *DataMigrator) PrepareImport(ctx context.Context, owner, targetID string, targetRevision int, sourceKind, sourceID string) (DataImportPreview, error) {
	if owner == "" || ctx.Err() != nil || m.quiesce == nil || targetID == "" || targetRevision < 1 {
		return DataImportPreview{}, ErrUnavailable
	}
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return DataImportPreview{}, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return DataImportPreview{}, err
	}
	var profile *Profile
	for i := range catalog.Workspaces {
		if catalog.Workspaces[i].ID == targetID {
			if catalog.Workspaces[i].Revision != targetRevision {
				return DataImportPreview{}, ErrConflict
			}
			copied := catalog.Workspaces[i]
			profile = &copied
			break
		}
	}
	if profile == nil {
		return DataImportPreview{}, ErrConflict
	}
	major, ok := member(*profile, profile.Major)
	if !ok {
		return DataImportPreview{}, ErrInvalid
	}
	source, err := m.lifecycleSource(catalog, &history, sourceKind, sourceID)
	if err != nil {
		return DataImportPreview{}, err
	}
	if source.Kind == "retired" && source.WorkspaceID != "" && source.WorkspaceID == profile.ID {
		return DataImportPreview{}, ErrConflict
	}
	majorPhysical, err := inspectDir(major.Path)
	if err != nil {
		return DataImportPreview{}, err
	}
	app, err := inspectDir(m.store.Root)
	if err != nil {
		return DataImportPreview{}, err
	}
	if overlaps, err := dirsOverlap(majorPhysical, app); err != nil || overlaps {
		return DataImportPreview{}, ErrDataUnsafe
	}
	targetRoots, err := resolveDataPolicy(m.store.Root, major.Path, catalog)
	if err != nil {
		return DataImportPreview{}, err
	}
	if localKey(targetRoots.WorkspaceDataRoot) == localKey(source.Root) {
		return DataImportPreview{}, ErrConflict
	}
	for _, other := range catalog.Workspaces {
		if other.ID == profile.ID {
			continue
		}
		om, found := member(other, other.Major)
		if !found {
			continue
		}
		roots, rootErr := locationRoots(m.store.Root, om.Path, other.ID, other.WorkspaceDataLocation)
		if rootErr == nil && localKey(roots.WorkspaceDataRoot) == localKey(source.Root) {
			return DataImportPreview{}, ErrDataForeign
		}
	}
	sourceInv, err := inventoryDataSkippingWorktree(ctx, source.Root)
	if err != nil {
		return DataImportPreview{}, err
	}
	targetInv, err := inventoryData(ctx, targetRoots.WorkspaceDataRoot)
	if err != nil {
		return DataImportPreview{}, err
	}
	mode := "import"
	if source.MajorPath != "" && localKey(source.MajorPath) != localKey(major.Path) {
		mode = "relink"
	}
	importInv, preserveInv, expected, skipped, skippedCount := buildImportSet(sourceInv, targetInv, mode)
	preview := DataImportPreview{
		SourceKind: sourceKind, SourceID: sourceID, SourceName: source.Name,
		TargetWorkspaceID: profile.ID, TargetRevision: profile.Revision, TargetName: profile.Name,
		From: source.Root, To: targetRoots.WorkspaceDataRoot, Files: importInv.files, Bytes: importInv.bytes,
		Source: summaryOfInventory(sourceInv), Target: summaryOfInventory(targetInv),
		TargetFiles: targetInv.files, TargetBytes: targetInv.bytes,
		Skipped: skipped, SkippedCount: skippedCount,
		NeedsBackup: targetInv.exists && targetInv.files > 0,
		Notice:      importNotice(skippedCount, preserveInv, mode == "relink"),
		Relink:      mode == "relink", SourceLocation: string(source.Location), TargetLocation: string(targetRoots.Location),
	}
	diff := diffInventories(targetInv, importInv)
	preview.Conflict = &diff
	pending := pendingDataLifecycle{
		kind: "import", sourceKind: sourceKind, sourceID: sourceID, source: source, sourceInv: sourceInv,
		targetID: profile.ID, targetRev: profile.Revision, targetName: profile.Name,
		targetLocation: targetRoots.Location, targetRoot: targetRoots.WorkspaceDataRoot,
		targetMajorPath: major.Path, targetInv: targetInv, importInv: importInv, preserveInv: preserveInv,
		expectedInv: expected, skipped: skipped, skippedCount: skippedCount, mode: mode,
		relink: mode == "relink", major: majorPhysical, app: app, notice: preview.Notice,
	}
	ticket, err := m.storeLifecycleTicket(owner, pending)
	if err != nil {
		return DataImportPreview{}, err
	}
	preview.Ticket = ticket
	return preview, nil
}

func (m *DataMigrator) ApplyImport(ctx context.Context, owner, ticket string) (DataImportResult, error) {
	p, ok := m.claimLifecycle(owner, ticket)
	if !ok || ctx.Err() != nil || p.kind != "import" {
		return DataImportResult{}, ErrConflict
	}
	release, err := m.lockData(p.major, p.app, true)
	if err != nil {
		return DataImportResult{}, err
	}
	defer release()
	releaseSource, err := m.lockLifecycleSource(p)
	if err != nil {
		return DataImportResult{}, err
	}
	defer releaseSource()
	quiesced, err := m.quiesce(ctx, DataRoots{WorkspaceDataRoot: p.targetRoot})
	if err != nil {
		return DataImportResult{}, err
	}
	if quiesced == nil {
		return DataImportResult{}, ErrDataBusy
	}
	defer quiesced()
	return m.applyImportHeld(ctx, ticket, p)
}

func (m *DataMigrator) applyImportHeld(ctx context.Context, ticket string, p pendingDataLifecycle) (DataImportResult, error) {
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return DataImportResult{}, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return DataImportResult{}, err
	}
	var profile *Profile
	for i := range catalog.Workspaces {
		if catalog.Workspaces[i].ID == p.targetID {
			if catalog.Workspaces[i].Revision != p.targetRev {
				return DataImportResult{}, ErrConflict
			}
			copied := catalog.Workspaces[i]
			profile = &copied
			break
		}
	}
	if profile == nil {
		return DataImportResult{}, ErrConflict
	}
	major, ok := member(*profile, profile.Major)
	if !ok || localKey(major.Path) != localKey(p.targetMajorPath) {
		return DataImportResult{}, ErrConflict
	}
	physical, err := inspectDir(major.Path)
	if err != nil || !os.SameFile(physical.info, p.major.info) || localKey(physical.canonical) != localKey(p.major.canonical) {
		if err == nil {
			err = ErrDataChanged
		}
		return DataImportResult{}, err
	}
	app, err := inspectDir(m.store.Root)
	if err != nil || !os.SameFile(app.info, p.app.info) || localKey(app.canonical) != localKey(p.app.canonical) {
		if err == nil {
			err = ErrDataChanged
		}
		return DataImportResult{}, err
	}
	source, err := m.lifecycleSource(catalog, &history, p.sourceKind, p.sourceID)
	if err != nil {
		return DataImportResult{}, err
	}
	if localKey(source.Root) != localKey(p.source.Root) {
		return DataImportResult{}, ErrDataChanged
	}
	targetRoots, err := resolveDataPolicy(m.store.Root, major.Path, catalog)
	if err != nil {
		return DataImportResult{}, err
	}
	if localKey(targetRoots.WorkspaceDataRoot) != localKey(p.targetRoot) || targetRoots.Location != p.targetLocation {
		return DataImportResult{}, ErrDataChanged
	}
	sourceInv, err := inventoryDataSkippingWorktree(ctx, p.source.Root)
	if err != nil {
		return DataImportResult{}, err
	}
	targetInv, err := inventoryData(ctx, targetRoots.WorkspaceDataRoot)
	if err != nil {
		return DataImportResult{}, err
	}
	if !sameInventory(sourceInv, p.sourceInv) || !sameInventory(targetInv, p.targetInv) {
		return DataImportResult{}, ErrDataChanged
	}
	importInv, preserveInv, expected, skipped, skippedCount := buildImportSet(sourceInv, targetInv, p.mode)
	if !sameInventory(importInv, p.importInv) || !sameInventory(preserveInv, p.preserveInv) ||
		!sameInventory(expected, p.expectedInv) || skippedCount != p.skippedCount {
		return DataImportResult{}, ErrDataChanged
	}
	backupID := ""
	if targetInv.exists && targetInv.files > 0 {
		backup, backupErr := m.createDataBackup(ctx, profile.ID, profile.Name, major.Path,
			targetRoots.Location, targetRoots.WorkspaceDataRoot, targetInv, "before-import")
		if backupErr != nil {
			return DataImportResult{}, backupErr
		}
		backupID = backup.ID
	}
	now := m.now().UnixMilli()
	migration := MigrationRecord{
		ID: ticket, WorkspaceID: profile.ID, WorkspaceName: profile.Name,
		From: DataLocation(p.sourceKind), To: targetRoots.Location,
		FromRoot: p.source.Root, ToRoot: targetRoots.WorkspaceDataRoot,
		State: "prepared", StartedAt: now, Source: summaryOfInventory(sourceInv),
		TempPath: filepath.Join(filepath.Dir(targetRoots.WorkspaceDataRoot), ".cadt-incoming-"+ticket),
		Notice:   "导入来源：" + p.sourceKind,
	}
	beforeSummary := summaryOfInventory(targetInv)
	migration.TargetBefore = &beforeSummary
	journal := dataMoveJournal{ID: profile.ID, Revision: profile.Revision, From: targetRoots.Location,
		To: targetRoots.Location, Ticket: ticket, State: "prepared", Digest: importInv.digest}
	journalPath, jerr := m.writeDataIntent(journal)
	if jerr != nil {
		if backupID != "" {
			m.discardDataBackup(backupID)
		}
		return DataImportResult{}, jerr
	}
	if err := m.saveMigrationIntent(migration); err != nil {
		_ = os.Remove(journalPath)
		if backupID != "" {
			m.discardDataBackup(backupID)
		}
		return DataImportResult{}, err
	}
	commit := func() (Profile, error) {
		if err := ctx.Err(); err != nil {
			return Profile{}, err
		}
		journal.State = "verified"
		if err := putDataJournal(journalPath, journal); err != nil {
			return Profile{}, err
		}
		saved, err := m.store.bumpDataRevision(profile.ID, profile.Revision, func(item *Profile) {
			item.Name = profile.Name
		})
		if err == nil {
			journal.State = "committed"
			_ = putDataJournal(journalPath, journal)
		}
		return saved, err
	}
	saved, swapErr := m.publishImportWithCommit(ctx, ticket, targetRoots, p.source.Root, importInv, preserveInv, expected, targetInv.exists, nil, commit)
	if swapErr != nil {
		restored := false
		if after, invErr := inventoryData(ctx, targetRoots.WorkspaceDataRoot); invErr == nil && sameInventory(after, targetInv) {
			restored = true
		}
		if backupID != "" && restored {
			m.discardDataBackup(backupID)
			backupID = ""
		}
		state := "failed"
		if !restored {
			state = "interrupted"
		}
		m.finishImportHistory(migration, Profile{}, targetRoots, DataSummary{}, p, backupID, state, swapErr, expected)
		_ = os.Remove(journalPath)
		return DataImportResult{}, swapErr
	}
	resultSummary := summaryOfInventory(expected)
	if len(expected.entries) == 0 {
		resultSummary = DataSummary{}
	}
	m.finishImportHistory(migration, saved, targetRoots, resultSummary, p, backupID, "committed", nil, expected)
	return DataImportResult{
		Profile: saved, BackupID: backupID, Files: importInv.files, Bytes: importInv.bytes,
		Skipped: skipped, SkippedCount: skippedCount, TargetRoot: targetRoots.WorkspaceDataRoot,
		Notice: importNotice(skippedCount, preserveInv, p.mode == "relink"),
	}, nil
}

// finishImportHistory updates the migration/active/source records after an
// import. Post-commit failures are ignored for the same reason as migrations.
func (m *DataMigrator) finishImportHistory(record MigrationRecord, saved Profile, targetRoots DataRoots,
	result DataSummary, p pendingDataLifecycle, backupID, state string, opErr error, expected dataInventory) {
	record.State = state
	record.FinishedAt = m.now().UnixMilli()
	record.BackupID = backupID
	record.ResultLocation = targetRoots.Location
	record.ResultRoot = targetRoots.WorkspaceDataRoot
	record.ResultSummary = result
	if state == "committed" || state == "failed" {
		record.TempPath = ""
	}
	if opErr != nil {
		record.Error = opErr.Error()
	}
	_ = m.store.updateHistory(func(history *DataHistory) (bool, error) {
		upsertMigrationRecord(history, record)
		if state == "committed" && saved.ID != "" {
			active := DataRecord{WorkspaceID: saved.ID}
			if existing := findDataRecord(history, saved.ID); existing != nil {
				active = *existing
			}
			major, _ := member(saved, saved.Major)
			active.Name, active.Icon, active.Color = saved.Name, saved.Icon, saved.Color
			active.MajorPath = major.Path
			active.CurrentLocation = targetRoots.Location
			active.CurrentRoot = targetRoots.WorkspaceDataRoot
			active.LastRevision = saved.Revision
			active.CurrentSummary = result
			active.Removed = false
			upsertDataRecord(history, active)
		}
		if p.sourceKind == "backup" && p.sourceID != "" {
			if backup := findBackupRecord(history, p.sourceID); backup != nil && state == "committed" {
				backup.RestoredAt = record.FinishedAt
				if saved.ID != "" {
					backup.RestoredTo = saved.ID
				}
			}
		}
		if p.sourceKind == "retired" && p.source.WorkspaceID != "" {
			sourceRecord := DataRecord{WorkspaceID: p.source.WorkspaceID}
			if existing := findDataRecord(history, p.source.WorkspaceID); existing != nil {
				sourceRecord = *existing
			}
			if sourceRecord.Name == "" {
				sourceRecord.Name = p.source.Name
			}
			if sourceRecord.MajorPath == "" {
				sourceRecord.MajorPath = p.source.MajorPath
			}
			sourceRecord.CurrentLocation = DataInApp
			if sourceRecord.CurrentRoot == "" {
				sourceRecord.CurrentRoot = p.source.Root
			}
			if !sourceRecord.CurrentSummary.Exists {
				sourceRecord.CurrentSummary = summaryOfInventory(p.sourceInv)
			}
			sourceRecord.Removed = true
			if state == "committed" && saved.ID != "" {
				if p.relink {
					sourceRecord.RelinkedTo = saved.ID
				} else {
					sourceRecord.ImportedTo = saved.ID
				}
				sourceRecord.ImportedAt = record.FinishedAt
			}
			upsertDataRecord(history, sourceRecord)
		}
		if len(history.Migrations) > maxDataMigrations {
			history.Migrations = append([]MigrationRecord{}, history.Migrations[len(history.Migrations)-maxDataMigrations:]...)
		}
		return true, nil
	})
}

// publishImportWithCommit stages source entries plus preserved target entries
// into the target parent, swaps them in with rollback on failure, and verifies
// the published manifest before running commit.
func (m *DataMigrator) publishImportWithCommit(ctx context.Context, ticket string, targetRoots DataRoots,
	sourceRoot string, importInv, preserveInv, expected dataInventory, targetExisted bool,
	beforeCommit func() error, commit func() (Profile, error)) (Profile, error) {
	if filepath.Base(targetRoots.WorkspaceDataRoot) != ".cadt" {
		return Profile{}, ErrDataUnsafe
	}
	target, err := m.dataTargetParent(targetRoots)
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
	hasContent := expected.exists && len(expected.entries) > 0
	staged := false
	if hasContent {
		if err := target.Mkdir(temporary, 0o700); err != nil {
			return Profile{}, err
		}
		staged = true
		stage, err := openOrdinaryChild(target, temporary)
		if err != nil {
			_ = target.RemoveAll(temporary)
			return Profile{}, err
		}
		cleanupStage := func() {
			_ = stage.Close()
			_ = target.RemoveAll(temporary)
		}
		if importInv.exists && len(importInv.entries) > 0 {
			source, present, err := ordinaryDataRoot(sourceRoot)
			if err != nil || !present {
				cleanupStage()
				if err == nil {
					err = ErrDataChanged
				}
				return Profile{}, err
			}
			copyErr := stageDataInventory(ctx, source, stage, importInv)
			_ = source.Close()
			if copyErr != nil {
				cleanupStage()
				return Profile{}, copyErr
			}
		}
		if preserveInv.exists && len(preserveInv.entries) > 0 {
			preserved, present, err := ordinaryDataRoot(targetRoots.WorkspaceDataRoot)
			if err != nil || !present {
				cleanupStage()
				if err == nil {
					err = ErrDataChanged
				}
				return Profile{}, err
			}
			copyErr := stageDataInventory(ctx, preserved, stage, preserveInv)
			_ = preserved.Close()
			if copyErr != nil {
				cleanupStage()
				return Profile{}, copyErr
			}
		}
		actual, checkErr := inventoryDataAt(ctx, stage)
		closeErr := stage.Close()
		if err := errors.Join(checkErr, closeErr); err != nil {
			_ = target.RemoveAll(temporary)
			return Profile{}, err
		}
		if !sameInventory(actual, expected) {
			_ = target.RemoveAll(temporary)
			return Profile{}, ErrDataChanged
		}
		if err := ctx.Err(); err != nil {
			_ = target.RemoveAll(temporary)
			return Profile{}, err
		}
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
	if hasContent {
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
		actual, err := inventoryData(ctx, targetRoots.WorkspaceDataRoot)
		if err != nil {
			return err
		}
		if hasContent {
			if !sameInventory(actual, expected) {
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
			_ = target.RemoveAll(previous)
		}
		return saved, nil
	}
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

// ---- Restore retired/backup data into a brand-new workspace profile ----

type RestoreNewRequest struct {
	Draft      SaveRequest `json:"draft"`
	SourceKind string      `json:"sourceKind"`
	SourceID   string      `json:"sourceId"`
	Relink     bool        `json:"relink,omitempty"`
}

func (m *DataMigrator) PrepareRestoreNew(ctx context.Context, owner string, req RestoreNewRequest) (DataImportPreview, error) {
	if owner == "" || ctx.Err() != nil || m.quiesce == nil {
		return DataImportPreview{}, ErrUnavailable
	}
	if req.Draft.ID != "" || req.Draft.ExpectedRevision != 0 {
		return DataImportPreview{}, ErrInvalid
	}
	majorPath, err := draftMajorPath(req.Draft)
	if err != nil {
		return DataImportPreview{}, err
	}
	physical, err := inspectDir(majorPath)
	if err != nil {
		return DataImportPreview{}, err
	}
	if localKey(physical.path) != localKey(physical.canonical) {
		return DataImportPreview{}, ErrInvalid
	}
	app, err := inspectDir(m.store.Root)
	if err != nil {
		return DataImportPreview{}, err
	}
	if overlaps, err := dirsOverlap(physical, app); err != nil || overlaps {
		return DataImportPreview{}, ErrDataUnsafe
	}
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return DataImportPreview{}, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return DataImportPreview{}, err
	}
	for _, profile := range catalog.Workspaces {
		major, found := member(profile, profile.Major)
		if found && localKey(major.Path) == localKey(physical.canonical) {
			return DataImportPreview{}, ErrConflict
		}
	}
	source, err := m.lifecycleSource(catalog, &history, req.SourceKind, req.SourceID)
	if err != nil {
		return DataImportPreview{}, err
	}
	reserved, err := m.freshReservedDataWorkspaceID(physical.canonical)
	if err != nil {
		return DataImportPreview{}, err
	}
	targetRoots, err := locationRoots(m.store.Root, physical.canonical, reserved, DataInApp)
	if err != nil {
		return DataImportPreview{}, err
	}
	sourceInv, err := inventoryDataSkippingWorktree(ctx, source.Root)
	if err != nil {
		return DataImportPreview{}, err
	}
	targetInv, err := inventoryData(ctx, targetRoots.WorkspaceDataRoot)
	if err != nil {
		return DataImportPreview{}, err
	}
	mode := "restore"
	if req.Relink || (source.MajorPath != "" && localKey(source.MajorPath) != localKey(physical.canonical)) {
		mode = "relink"
	}
	importInv, preserveInv, expected, skipped, skippedCount := buildImportSet(sourceInv, targetInv, mode)
	if localKey(source.Root) == localKey(targetRoots.WorkspaceDataRoot) {
		return DataImportPreview{}, ErrConflict
	}
	name := strings.TrimSpace(req.Draft.Name)
	if name == "" {
		name = source.Name
	}
	preview := DataImportPreview{
		SourceKind: req.SourceKind, SourceID: req.SourceID, SourceName: source.Name,
		TargetName: name, From: source.Root, To: targetRoots.WorkspaceDataRoot,
		Files: importInv.files, Bytes: importInv.bytes, Source: summaryOfInventory(sourceInv),
		Target: summaryOfInventory(targetInv), TargetFiles: targetInv.files, TargetBytes: targetInv.bytes,
		Skipped: skipped, SkippedCount: skippedCount, NeedsBackup: targetInv.exists && targetInv.files > 0,
		Notice:     importNotice(skippedCount, preserveInv, mode == "relink"),
		ReservedID: reserved, Relink: mode == "relink",
		SourceLocation: string(source.Location), TargetLocation: string(DataInApp),
	}
	if targetInv.files > 0 && !sameInventory(targetInv, expected) {
		diff := diffInventories(targetInv, importInv)
		preview.Conflict = &diff
	}
	pending := pendingDataLifecycle{
		kind: "restore", sourceKind: req.SourceKind, sourceID: req.SourceID, source: source, sourceInv: sourceInv,
		targetLocation: DataInApp, targetRoot: targetRoots.WorkspaceDataRoot, targetMajorPath: physical.canonical,
		targetInv: targetInv, importInv: importInv, preserveInv: preserveInv, expectedInv: expected,
		skipped: skipped, skippedCount: skippedCount, mode: mode, relink: mode == "relink",
		reservedID: reserved, draft: req.Draft, major: physical, app: app, notice: preview.Notice,
		targetName: name,
	}
	ticket, err := m.storeLifecycleTicket(owner, pending)
	if err != nil {
		return DataImportPreview{}, err
	}
	preview.Ticket = ticket
	return preview, nil
}

func (m *DataMigrator) ApplyRestoreNew(ctx context.Context, owner, ticket string, draft SaveRequest) (DataImportResult, error) {
	p, ok := m.claimLifecycle(owner, ticket)
	if !ok || ctx.Err() != nil || p.kind != "restore" {
		return DataImportResult{}, ErrConflict
	}
	release, err := m.lockData(p.major, p.app, true)
	if err != nil {
		return DataImportResult{}, err
	}
	defer release()
	releaseSource, err := m.lockLifecycleSource(p)
	if err != nil {
		return DataImportResult{}, err
	}
	defer releaseSource()
	quiesced, err := m.quiesce(ctx, DataRoots{WorkspaceDataRoot: p.targetRoot})
	if err != nil {
		return DataImportResult{}, err
	}
	if quiesced == nil {
		return DataImportResult{}, ErrDataBusy
	}
	defer quiesced()
	return m.applyRestoreNewHeld(ctx, ticket, p, draft)
}

func (m *DataMigrator) applyRestoreNewHeld(ctx context.Context, ticket string, p pendingDataLifecycle, draft SaveRequest) (DataImportResult, error) {
	if len(draft.Roots) < 1 {
		draft = p.draft
	}
	if draft.ID != "" || draft.ExpectedRevision != 0 {
		return DataImportResult{}, ErrInvalid
	}
	majorPath, err := draftMajorPath(draft)
	if err != nil {
		return DataImportResult{}, err
	}
	physical, err := inspectDir(majorPath)
	if err != nil || !os.SameFile(physical.info, p.major.info) || localKey(physical.canonical) != localKey(p.major.canonical) {
		if err == nil {
			err = ErrDataChanged
		}
		return DataImportResult{}, err
	}
	app, err := inspectDir(m.store.Root)
	if err != nil || !os.SameFile(app.info, p.app.info) || localKey(app.canonical) != localKey(p.app.canonical) {
		if err == nil {
			err = ErrDataChanged
		}
		return DataImportResult{}, err
	}
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return DataImportResult{}, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return DataImportResult{}, err
	}
	for _, profile := range catalog.Workspaces {
		major, found := member(profile, profile.Major)
		if found && localKey(major.Path) == localKey(physical.canonical) {
			return DataImportResult{}, ErrConflict
		}
	}
	source, err := m.lifecycleSource(catalog, &history, p.sourceKind, p.sourceID)
	if err != nil {
		return DataImportResult{}, err
	}
	if localKey(source.Root) != localKey(p.source.Root) {
		return DataImportResult{}, ErrDataChanged
	}
	targetRoots, err := locationRoots(m.store.Root, physical.canonical, p.reservedID, DataInApp)
	if err != nil || localKey(targetRoots.WorkspaceDataRoot) != localKey(p.targetRoot) {
		if err == nil {
			err = ErrDataChanged
		}
		return DataImportResult{}, err
	}
	sourceInv, err := inventoryDataSkippingWorktree(ctx, p.source.Root)
	if err != nil {
		return DataImportResult{}, err
	}
	targetInv, err := inventoryData(ctx, targetRoots.WorkspaceDataRoot)
	if err != nil {
		return DataImportResult{}, err
	}
	if !sameInventory(sourceInv, p.sourceInv) || !sameInventory(targetInv, p.targetInv) {
		return DataImportResult{}, ErrDataChanged
	}
	importInv, preserveInv, expected, skipped, skippedCount := buildImportSet(sourceInv, targetInv, p.mode)
	if !sameInventory(importInv, p.importInv) || !sameInventory(preserveInv, p.preserveInv) ||
		!sameInventory(expected, p.expectedInv) || skippedCount != p.skippedCount {
		return DataImportResult{}, ErrDataChanged
	}
	// Ensure the retired source stays visible in the ledger after the catalog
	// retired entry is released by the profile save below.
	if p.sourceKind == "retired" && p.source.WorkspaceID != "" {
		if err := m.store.updateHistory(func(state *DataHistory) (bool, error) {
			if findDataRecord(state, p.source.WorkspaceID) != nil {
				return false, nil
			}
			state.Records = append(state.Records, DataRecord{
				WorkspaceID: p.source.WorkspaceID, Name: p.source.Name, MajorPath: p.source.MajorPath,
				CurrentLocation: DataInApp, CurrentRoot: p.source.Root,
				CurrentSummary: summaryOfInventory(sourceInv), Removed: true, RemovedAt: nowMillis(),
			})
			return true, nil
		}); err != nil {
			return DataImportResult{}, err
		}
	}
	backupID := ""
	if targetInv.exists && targetInv.files > 0 && !sameInventory(targetInv, expected) {
		backup, backupErr := m.createDataBackup(ctx, p.reservedID, p.targetName, physical.canonical,
			DataInApp, p.targetRoot, targetInv, "before-restore-new")
		if backupErr != nil {
			return DataImportResult{}, backupErr
		}
		backupID = backup.ID
	}
	now := m.now().UnixMilli()
	migration := MigrationRecord{
		ID: ticket, WorkspaceID: p.reservedID, WorkspaceName: p.targetName,
		From: DataLocation(p.sourceKind), To: DataInApp, FromRoot: p.source.Root, ToRoot: p.targetRoot,
		State: "prepared", StartedAt: now, Source: summaryOfInventory(sourceInv),
		TempPath: filepath.Join(filepath.Dir(p.targetRoot), ".cadt-incoming-"+ticket),
		BackupID: backupID, Notice: map[bool]string{true: "重新关联主目录", false: "恢复已有工作区数据"}[p.relink],
	}
	if targetInv.exists {
		before := summaryOfInventory(targetInv)
		migration.TargetBefore = &before
	}
	journal := dataMoveJournal{ID: p.reservedID, Revision: 0, From: DataLocation(p.sourceKind), To: DataInApp,
		Ticket: ticket, State: "prepared", Digest: importInv.digest}
	journalPath, jerr := m.writeDataIntent(journal)
	if jerr != nil {
		if backupID != "" {
			m.discardDataBackup(backupID)
		}
		return DataImportResult{}, jerr
	}
	if err := m.saveMigrationIntent(migration); err != nil {
		_ = os.Remove(journalPath)
		if backupID != "" {
			m.discardDataBackup(backupID)
		}
		return DataImportResult{}, err
	}
	commit := func() (Profile, error) {
		if err := ctx.Err(); err != nil {
			return Profile{}, err
		}
		identity, err := inspectDir(majorPath)
		if err != nil {
			return Profile{}, err
		}
		if localKey(identity.canonical) != localKey(p.major.canonical) {
			return Profile{}, ErrConflict
		}
		journal.State = "verified"
		if err := putDataJournal(journalPath, journal); err != nil {
			return Profile{}, err
		}
		draftCopy := draft
		if strings.TrimSpace(draftCopy.Name) == "" {
			draftCopy.Name = p.targetName
		}
		draftCopy.WorkspaceDataLocation = DataInApp
		draftCopy.ExpectedRevision = 0
		draftCopy.ReleaseRetired = true
		saved, err := m.store.saveAdopted(draftCopy, p.reservedID)
		if err == nil {
			journal.State = "committed"
			_ = putDataJournal(journalPath, journal)
		}
		return saved, err
	}
	saved, swapErr := m.publishImportWithCommit(ctx, ticket, targetRoots, p.source.Root, importInv, preserveInv, expected, targetInv.exists, nil, commit)
	if swapErr != nil {
		restored := false
		if after, invErr := inventoryData(ctx, targetRoots.WorkspaceDataRoot); invErr == nil && sameInventory(after, targetInv) {
			restored = true
		}
		if backupID != "" && restored {
			m.discardDataBackup(backupID)
			backupID = ""
		}
		state := "failed"
		if !restored {
			state = "interrupted"
		}
		m.finishRestoreHistory(migration, Profile{}, targetRoots, DataSummary{}, p, backupID, state, swapErr)
		_ = os.Remove(journalPath)
		return DataImportResult{}, swapErr
	}
	resultSummary := summaryOfInventory(expected)
	if len(expected.entries) == 0 {
		resultSummary = DataSummary{}
	}
	m.finishRestoreHistory(migration, saved, targetRoots, resultSummary, p, backupID, "committed", nil)
	return DataImportResult{
		Profile: saved, BackupID: backupID, Files: importInv.files, Bytes: importInv.bytes,
		Skipped: skipped, SkippedCount: skippedCount, TargetRoot: targetRoots.WorkspaceDataRoot,
		Notice: importNotice(skippedCount, preserveInv, p.mode == "relink"),
	}, nil
}

func (m *DataMigrator) finishRestoreHistory(record MigrationRecord, saved Profile, targetRoots DataRoots,
	result DataSummary, p pendingDataLifecycle, backupID, state string, opErr error) {
	record.State = state
	record.FinishedAt = m.now().UnixMilli()
	record.BackupID = backupID
	record.ResultLocation = targetRoots.Location
	record.ResultRoot = targetRoots.WorkspaceDataRoot
	record.ResultSummary = result
	if state == "committed" || state == "failed" {
		record.TempPath = ""
	}
	if opErr != nil {
		record.Error = opErr.Error()
	}
	_ = m.store.updateHistory(func(history *DataHistory) (bool, error) {
		upsertMigrationRecord(history, record)
		if state == "committed" && saved.ID != "" {
			major, _ := member(saved, saved.Major)
			active := DataRecord{WorkspaceID: saved.ID}
			if existing := findDataRecord(history, saved.ID); existing != nil {
				active = *existing
			}
			active.Name, active.Icon, active.Color = saved.Name, saved.Icon, saved.Color
			active.MajorPath = major.Path
			active.CurrentLocation = DataInApp
			active.CurrentRoot = targetRoots.WorkspaceDataRoot
			active.LastRevision = saved.Revision
			active.CurrentSummary = result
			active.Removed = false
			if p.relink && p.source.WorkspaceID != "" {
				active.RelinkedFrom = p.source.WorkspaceID
			}
			upsertDataRecord(history, active)
		}
		if p.sourceKind == "retired" && p.source.WorkspaceID != "" {
			sourceRecord := DataRecord{WorkspaceID: p.source.WorkspaceID}
			if existing := findDataRecord(history, p.source.WorkspaceID); existing != nil {
				sourceRecord = *existing
			}
			if sourceRecord.Name == "" {
				sourceRecord.Name = p.source.Name
			}
			if sourceRecord.MajorPath == "" {
				sourceRecord.MajorPath = p.source.MajorPath
			}
			sourceRecord.CurrentLocation = DataInApp
			if sourceRecord.CurrentRoot == "" {
				sourceRecord.CurrentRoot = p.source.Root
			}
			if !sourceRecord.CurrentSummary.Exists {
				sourceRecord.CurrentSummary = summaryOfInventory(p.sourceInv)
			}
			sourceRecord.Removed = true
			if state == "committed" && saved.ID != "" {
				if p.relink {
					sourceRecord.RelinkedTo = saved.ID
				} else {
					sourceRecord.ImportedTo = saved.ID
				}
				sourceRecord.ImportedAt = record.FinishedAt
			}
			upsertDataRecord(history, sourceRecord)
		}
		if p.sourceKind == "backup" && p.sourceID != "" && state == "committed" && saved.ID != "" {
			if backup := findBackupRecord(history, p.sourceID); backup != nil {
				backup.RestoredAt = record.FinishedAt
				backup.RestoredTo = saved.ID
			}
		}
		if len(history.Migrations) > maxDataMigrations {
			history.Migrations = append([]MigrationRecord{}, history.Migrations[len(history.Migrations)-maxDataMigrations:]...)
		}
		return true, nil
	})
}
