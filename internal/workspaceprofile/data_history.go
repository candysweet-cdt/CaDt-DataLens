// Workspace data history: host-owned migration ledger, controlled backups and
// target classification. Nothing here grants file access; every path is derived
// from a verified profile or a previously recorded operation.
package workspaceprofile

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"datalens/internal/atomfile"
)

const (
	dataHistoryFile         = "workspace-data-history.json"
	dataBackupsDir          = "workspace-data-backups"
	dataMovesDir            = ".workspace-data-moves"
	dataGatesDir            = ".workspace-data-gates"
	maxDataHistoryRecords   = 2048
	maxDataBackups          = 256
	maxDataMigrations       = 512
	maxDataDiffEntries      = 500
	maxDataSensitiveReport  = 200
	maxDataHistoryFileBytes = 8 << 20
)

var (
	ErrDataForeign = errors.New("目标位置属于其他工作区的数据，不能覆盖")
	ErrDataMissing = errors.New("工作区数据位置已不存在，请刷新后重试")
)

type DataSummary struct {
	Exists    bool   `json:"exists"`
	Files     int    `json:"files"`
	Bytes     int64  `json:"bytes"`
	Digest    string `json:"digest,omitempty"`
	UpdatedAt int64  `json:"updatedAt,omitempty"`
}

func summaryOfInventory(inv dataInventory) DataSummary {
	return DataSummary{Exists: inv.exists, Files: inv.files, Bytes: inv.bytes, Digest: inv.digest, UpdatedAt: inv.updatedAt}
}

func (a DataSummary) sameData(b DataSummary) bool {
	return a.Exists == b.Exists && a.Files == b.Files && a.Bytes == b.Bytes && a.Digest == b.Digest
}

// RetainedCopy identifies a copy left behind by an earlier migration. It is
// trusted only together with the recorded workspace id and content manifest.
type RetainedCopy struct {
	Location    DataLocation `json:"location"`
	Root        string       `json:"root"`
	Summary     DataSummary  `json:"summary"`
	CapturedAt  int64        `json:"capturedAt"`
	WorkspaceID string       `json:"workspaceId"`
}

type DataRecord struct {
	WorkspaceID     string        `json:"workspaceId"`
	Name            string        `json:"name,omitempty"`
	Icon            string        `json:"icon,omitempty"`
	Color           string        `json:"color,omitempty"`
	MajorPath       string        `json:"majorPath,omitempty"`
	CurrentLocation DataLocation  `json:"currentLocation,omitempty"`
	CurrentRoot     string        `json:"currentRoot,omitempty"`
	LastRevision    int           `json:"lastRevision,omitempty"`
	CurrentSummary  DataSummary   `json:"currentSummary"`
	Retained        *RetainedCopy `json:"retained,omitempty"`
	Removed         bool          `json:"removed,omitempty"`
	RemovedAt       int64         `json:"removedAt,omitempty"`
	DataDeletedAt   int64         `json:"dataDeletedAt,omitempty"`
	ImportedTo      string        `json:"importedTo,omitempty"`
	ImportedAt      int64         `json:"importedAt,omitempty"`
	RelinkedTo      string        `json:"relinkedTo,omitempty"`
	RelinkedFrom    string        `json:"relinkedFrom,omitempty"`
}

type BackupRecord struct {
	ID             string       `json:"id"`
	WorkspaceID    string       `json:"workspaceId,omitempty"`
	WorkspaceName  string       `json:"workspaceName,omitempty"`
	Reason         string       `json:"reason,omitempty"`
	CreatedAt      int64        `json:"createdAt"`
	SourceLocation DataLocation `json:"sourceLocation,omitempty"`
	SourceRoot     string       `json:"sourceRoot,omitempty"`
	MajorPath      string       `json:"majorPath,omitempty"`
	Files          int          `json:"files"`
	Bytes          int64        `json:"bytes"`
	Digest         string       `json:"digest"`
	RestoredAt     int64        `json:"restoredAt,omitempty"`
	RestoredTo     string       `json:"restoredTo,omitempty"`
}

type MigrationRecord struct {
	ID             string       `json:"id"`
	WorkspaceID    string       `json:"workspaceId,omitempty"`
	WorkspaceName  string       `json:"workspaceName,omitempty"`
	From           DataLocation `json:"from,omitempty"`
	To             DataLocation `json:"to,omitempty"`
	FromRoot       string       `json:"fromRoot,omitempty"`
	ToRoot         string       `json:"toRoot,omitempty"`
	State          string       `json:"state"`
	StartedAt      int64        `json:"startedAt"`
	FinishedAt     int64        `json:"finishedAt,omitempty"`
	Source         DataSummary  `json:"source"`
	TargetBefore   *DataSummary `json:"targetBefore,omitempty"`
	ResultSummary  DataSummary  `json:"resultSummary,omitempty"`
	ResultLocation DataLocation `json:"resultLocation,omitempty"`
	ResultRoot     string       `json:"resultRoot,omitempty"`
	BackupID       string       `json:"backupId,omitempty"`
	TempPath       string       `json:"tempPath,omitempty"`
	Decision       string       `json:"decision,omitempty"`
	Error          string       `json:"error,omitempty"`
	Notice         string       `json:"notice,omitempty"`
}

type DataHistory struct {
	Version    int               `json:"version"`
	Records    []DataRecord      `json:"records"`
	Backups    []BackupRecord    `json:"backups"`
	Migrations []MigrationRecord `json:"migrations"`
}

func (s Store) historyPath() (string, error) {
	if !filepath.IsAbs(s.Root) {
		return "", ErrUnavailable
	}
	return filepath.Join(s.Root, dataHistoryFile), nil
}

func validDataHistory(state DataHistory) bool {
	if state.Version != 1 || len(state.Records) > maxDataHistoryRecords || len(state.Backups) > maxDataBackups ||
		len(state.Migrations) > maxDataMigrations {
		return false
	}
	ids := make(map[string]bool)
	for _, record := range state.Records {
		if record.WorkspaceID == "" || ids[record.WorkspaceID] {
			return false
		}
		ids[record.WorkspaceID] = true
	}
	return true
}

func readDataHistory(path string) (DataHistory, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return DataHistory{Version: 1, Records: []DataRecord{}, Backups: []BackupRecord{}, Migrations: []MigrationRecord{}}, nil
	}
	if err != nil {
		return DataHistory{}, fmt.Errorf("%w：%v", ErrUnavailable, err)
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxDataHistoryFileBytes+1))
	if err != nil || len(raw) > maxDataHistoryFileBytes {
		return DataHistory{}, ErrUnavailable
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	var state DataHistory
	if err := d.Decode(&state); err != nil {
		return DataHistory{}, ErrUnavailable
	}
	var tail any
	if err := d.Decode(&tail); !errors.Is(err, io.EOF) {
		return DataHistory{}, ErrUnavailable
	}
	if !validDataHistory(state) {
		return DataHistory{}, ErrUnavailable
	}
	if state.Records == nil {
		state.Records = []DataRecord{}
	}
	if state.Backups == nil {
		state.Backups = []BackupRecord{}
	}
	if state.Migrations == nil {
		state.Migrations = []MigrationRecord{}
	}
	return state, nil
}

// loadHistory reads without creating or locking anything.
func (s Store) loadHistory() (DataHistory, error) {
	path, err := s.historyPath()
	if err != nil {
		return DataHistory{}, err
	}
	return readDataHistory(path)
}

func (s Store) updateHistory(fn func(*DataHistory) (bool, error)) error {
	path, err := s.historyPath()
	if err != nil {
		return err
	}
	if s.LockWriter == nil {
		return ErrUnavailable
	}
	if err := os.MkdirAll(s.Root, 0o700); err != nil {
		return err
	}
	release, err := s.LockWriter(path + ".lock")
	if err != nil {
		return err
	}
	defer release()
	state, err := readDataHistory(path)
	if err != nil {
		return err
	}
	dirty, err := fn(&state)
	if err != nil || !dirty {
		return err
	}
	if len(state.Records) > maxDataHistoryRecords || len(state.Backups) > maxDataBackups || len(state.Migrations) > maxDataMigrations {
		return ErrDataBudget
	}
	if !validDataHistory(state) {
		return ErrInvalid
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	if len(data) >= maxDataHistoryFileBytes {
		return ErrDataBudget
	}
	return atomfile.WriteFileAtomicMode(path, append(data, '\n'), 0o600)
}

func findDataRecord(state *DataHistory, workspaceID string) *DataRecord {
	for i := range state.Records {
		if state.Records[i].WorkspaceID == workspaceID {
			return &state.Records[i]
		}
	}
	return nil
}

func upsertDataRecord(state *DataHistory, record DataRecord) *DataRecord {
	if existing := findDataRecord(state, record.WorkspaceID); existing != nil {
		*existing = record
		return existing
	}
	state.Records = append(state.Records, record)
	return &state.Records[len(state.Records)-1]
}

func findBackupRecord(state *DataHistory, backupID string) *BackupRecord {
	for i := range state.Backups {
		if state.Backups[i].ID == backupID {
			return &state.Backups[i]
		}
	}
	return nil
}

func upsertBackupRecord(state *DataHistory, record BackupRecord) {
	if existing := findBackupRecord(state, record.ID); existing != nil {
		*existing = record
		return
	}
	state.Backups = append(state.Backups, record)
}

func removeBackupRecord(state *DataHistory, backupID string) bool {
	for i := range state.Backups {
		if state.Backups[i].ID == backupID {
			state.Backups = append(state.Backups[:i], state.Backups[i+1:]...)
			return true
		}
	}
	return false
}

func upsertMigrationRecord(state *DataHistory, record MigrationRecord) {
	for i := range state.Migrations {
		if state.Migrations[i].ID == record.ID {
			state.Migrations[i] = record
			return
		}
	}
	state.Migrations = append(state.Migrations, record)
}

func (s Store) backupPath(backupID string) (string, error) {
	if !validBackupID(backupID) || !filepath.IsAbs(s.Root) {
		return "", ErrInvalid
	}
	return filepath.Join(s.Root, dataBackupsDir, backupID), nil
}

func (s Store) backupDataRoot(backupID string) (string, error) {
	dir, err := s.backupPath(backupID)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "data"), nil
}

func validBackupID(id string) bool {
	return validPrefixedDataID(id, "bk-")
}

func validPrefixedDataID(id, prefix string) bool {
	if !strings.HasPrefix(id, prefix) || len(id) != len(prefix)+32 {
		return false
	}
	for _, c := range id[len(prefix):] {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// ---- data categories and diff ----

type DataCategoryStat struct {
	Key       string `json:"key"`
	Label     string `json:"label"`
	Files     int    `json:"files"`
	Bytes     int64  `json:"bytes"`
	Sensitive bool   `json:"sensitive,omitempty"`
}

type DataDiffEntry struct {
	Path             string `json:"path"`
	Change           string `json:"change"`
	Category         string `json:"category"`
	CategoryLabel    string `json:"categoryLabel"`
	Sensitive        bool   `json:"sensitive,omitempty"`
	CurrentBytes     int64  `json:"currentBytes"`
	TargetBytes      int64  `json:"targetBytes"`
	CurrentUpdatedAt int64  `json:"currentUpdatedAt,omitempty"`
	TargetUpdatedAt  int64  `json:"targetUpdatedAt,omitempty"`
}

type DataConflictInfo struct {
	Status                string             `json:"status,omitempty"`
	ModifiedSinceRetained bool               `json:"modifiedSinceRetained,omitempty"`
	AddedCount            int                `json:"addedCount"`
	ModifiedCount         int                `json:"modifiedCount"`
	RemovedCount          int                `json:"removedCount"`
	SameCount             int                `json:"sameCount"`
	Added                 []DataDiffEntry    `json:"added,omitempty"`
	Modified              []DataDiffEntry    `json:"modified,omitempty"`
	Removed               []DataDiffEntry    `json:"removed,omitempty"`
	Truncated             bool               `json:"truncated,omitempty"`
	Categories            []DataCategoryStat `json:"categories,omitempty"`
	Current               DataSummary        `json:"current"`
	Target                DataSummary        `json:"target"`
	RetainedAt            int64              `json:"retainedAt,omitempty"`
	Notice                string             `json:"notice,omitempty"`
}

// classifyDataPath maps one relative data path to a display category. The
// sensitive flag is what import/restore uses to avoid reviving trust.
func classifyDataPath(rel string) (key, label string, sensitive bool) {
	lower := strings.ToLower(strings.TrimPrefix(strings.ReplaceAll(rel, "\\", "/"), "./"))
	top, rest, _ := strings.Cut(lower, "/")
	switch top {
	case "memory":
		return "memory", "项目记忆", false
	case "cognition":
		return "cognition", "认知索引", false
	case "plan":
		return "plan", "计划", false
	case "logs":
		return "logs", "工作日志", false
	case "memo":
		return "memo", "工作区便签", false
	case "patches":
		return "patches", "补丁与备份", false
	case "skills":
		return "skills", "工作区技能", true
	case "permissions.json":
		return "permissions", "权限规则", true
	case "config":
		switch rest {
		case "git-commit-style.json":
			return "git-style", "Git 提交风格", false
		case "search-ignore":
			return "search-ignore", "搜索排除规则", false
		default:
			return "project-config", "项目级配置", true
		}
	case "hooks", "commands", "lifecycle-hooks.json", "commands.json":
		return "hooks", "启动钩子与项目命令", true
	case "tmp", "scratch":
		return "temporary", "临时文件", false
	case "gen":
		return "generated", "生成产物", false
	case "maps":
		return "maps", "项目逻辑图", false
	case "answers":
		return "answers", "回答页面", false
	case "rollback-backup":
		return "rollback", "回滚备份", false
	case "isolation-archive":
		return "isolation-archive", "隔离归档", false
	case "export-reports":
		return "exports", "导出报告", false
	case "worktree":
		return "worktree", "隔离工作树", true
	default:
		return "other", "其他", false
	}
}

func isSensitiveDataPath(rel string) bool {
	_, _, sensitive := classifyDataPath(rel)
	return sensitive
}

// importSkipPath decides which source paths are never imported into a new or
// existing workspace. Sensitive trust configuration stays behind in the
// retained source copy; relink also drops patches whose absolute paths refer
// to the old project location.
func importSkipPath(rel, mode string) (bool, string) {
	if isSensitiveDataPath(rel) {
		return true, "敏感配置不会自动恢复，需单独审查"
	}
	lower := strings.ToLower(strings.ReplaceAll(rel, "\\", "/"))
	if strings.HasPrefix(lower, "patches/") && mode == "relink" {
		return true, "补丁包含旧项目绝对路径，未自动重定位"
	}
	if strings.HasPrefix(lower, "worktree/") || lower == "worktree" {
		return true, "隔离工作树不能安全重定位"
	}
	return false, ""
}

func summarizeCategories(entries []dataEntry) []DataCategoryStat {
	index := map[string]int{}
	out := []DataCategoryStat{}
	for _, entry := range entries {
		if entry.dir {
			continue
		}
		key, label, sensitive := classifyDataPath(entry.rel)
		pos, ok := index[key]
		if !ok {
			pos = len(out)
			index[key] = pos
			out = append(out, DataCategoryStat{Key: key, Label: label, Sensitive: sensitive})
		}
		out[pos].Files++
		out[pos].Bytes += entry.size
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Bytes != out[j].Bytes {
			return out[i].Bytes > out[j].Bytes
		}
		return out[i].Label < out[j].Label
	})
	return out
}

// filterDataInventory keeps a subset of entries and recomputes the manifest.
// Directories are kept only when they contain a kept file (or are the root).
func filterDataInventory(inv dataInventory, skip func(rel string) (bool, string)) (dataInventory, int, []DataSkippedPath) {
	if !inv.exists {
		return inv, 0, nil
	}
	keptDirs := map[string]bool{}
	kept := make([]dataEntry, 0, len(inv.entries))
	skipped := []DataSkippedPath{}
	skippedCount := 0
	for _, entry := range inv.entries {
		if entry.dir {
			continue
		}
		if skip != nil {
			if rejected, reason := skip(entry.rel); rejected {
				skippedCount++
				if len(skipped) < maxDataSensitiveReport {
					skipped = append(skipped, DataSkippedPath{Path: entry.rel, Reason: reason})
				}
				continue
			}
		}
		kept = append(kept, entry)
		for dir := parentDataDir(entry.rel); dir != ""; dir = parentDataDir(dir) {
			keptDirs[dir] = true
		}
	}
	for _, entry := range inv.entries {
		if entry.dir && keptDirs[entry.rel] {
			kept = append(kept, entry)
		}
	}
	sort.Slice(kept, func(i, j int) bool { return kept[i].rel < kept[j].rel })
	out := dataInventory{exists: true, entries: kept, updatedAt: inv.updatedAt}
	for _, entry := range kept {
		if !entry.dir {
			out.files++
			out.bytes += entry.size
		}
	}
	out.digest = digestDataEntries(kept)
	return out, skippedCount, skipped
}

type DataSkippedPath struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

func parentDataDir(rel string) string {
	idx := strings.LastIndex(rel, "/")
	if idx <= 0 {
		return ""
	}
	return rel[:idx]
}

// combineDataInventories merges disjoint file sets (e.g. filtered import plus
// preserved sensitive files of the target) into one expected manifest.
func combineDataInventories(parts ...dataInventory) dataInventory {
	byRel := map[string]dataEntry{}
	dirs := map[string]bool{}
	updated := int64(0)
	for _, part := range parts {
		if part.updatedAt > updated {
			updated = part.updatedAt
		}
		for _, entry := range part.entries {
			if entry.dir {
				dirs[entry.rel] = true
				continue
			}
			if _, exists := byRel[entry.rel]; exists {
				continue
			}
			byRel[entry.rel] = entry
			for dir := parentDataDir(entry.rel); dir != ""; dir = parentDataDir(dir) {
				dirs[dir] = true
			}
		}
	}
	entries := make([]dataEntry, 0, len(byRel)+len(dirs))
	for _, entry := range byRel {
		entries = append(entries, entry)
	}
	for dir := range dirs {
		entries = append(entries, dataEntry{rel: dir, dir: true})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].rel < entries[j].rel })
	out := dataInventory{exists: len(entries) > 0, entries: entries, updatedAt: updated}
	for _, entry := range entries {
		if !entry.dir {
			out.files++
			out.bytes += entry.size
		}
	}
	out.digest = digestDataEntries(entries)
	return out
}

func diffInventories(current, target dataInventory) DataConflictInfo {
	info := DataConflictInfo{Current: summaryOfInventory(current), Target: summaryOfInventory(target)}
	curFiles := map[string]dataEntry{}
	tgtFiles := map[string]dataEntry{}
	for _, entry := range current.entries {
		if !entry.dir {
			curFiles[entry.rel] = entry
		}
	}
	for _, entry := range target.entries {
		if !entry.dir {
			tgtFiles[entry.rel] = entry
		}
	}
	addEntry := func(list *[]DataDiffEntry, change, rel string, cur, tgt *dataEntry) {
		key, label, sensitive := classifyDataPath(rel)
		item := DataDiffEntry{Path: rel, Change: change, Category: key, CategoryLabel: label, Sensitive: sensitive}
		if cur != nil {
			item.CurrentBytes, item.CurrentUpdatedAt = cur.size, cur.mtime
		}
		if tgt != nil {
			item.TargetBytes, item.TargetUpdatedAt = tgt.size, tgt.mtime
		}
		if len(*list) < maxDataDiffEntries {
			*list = append(*list, item)
		} else {
			info.Truncated = true
		}
	}
	changed := map[string]bool{}
	for rel, tgt := range tgtFiles {
		if cur, ok := curFiles[rel]; !ok {
			info.AddedCount++
			addEntry(&info.Added, "added", rel, nil, &tgt)
			changed[rel] = true
		} else if cur.digest != tgt.digest || cur.size != tgt.size {
			info.ModifiedCount++
			addEntry(&info.Modified, "modified", rel, &cur, &tgt)
			changed[rel] = true
		} else {
			info.SameCount++
		}
	}
	for rel, cur := range curFiles {
		if _, ok := tgtFiles[rel]; !ok {
			info.RemovedCount++
			addEntry(&info.Removed, "removed", rel, &cur, nil)
			changed[rel] = true
		}
	}
	sort.Slice(info.Added, func(i, j int) bool { return info.Added[i].Path < info.Added[j].Path })
	sort.Slice(info.Modified, func(i, j int) bool { return info.Modified[i].Path < info.Modified[j].Path })
	sort.Slice(info.Removed, func(i, j int) bool { return info.Removed[i].Path < info.Removed[j].Path })
	if len(changed) > 0 {
		statIndex := map[string]int{}
		for _, list := range [][]DataDiffEntry{info.Added, info.Modified, info.Removed} {
			for _, item := range list {
				pos, ok := statIndex[item.Category]
				if !ok {
					pos = len(info.Categories)
					statIndex[item.Category] = pos
					info.Categories = append(info.Categories, DataCategoryStat{Key: item.Category, Label: item.CategoryLabel, Sensitive: item.Sensitive})
				}
				info.Categories[pos].Files++
				info.Categories[pos].Bytes += maxInt64(item.CurrentBytes, item.TargetBytes)
			}
		}
		sort.SliceStable(info.Categories, func(i, j int) bool {
			if info.Categories[i].Files != info.Categories[j].Files {
				return info.Categories[i].Files > info.Categories[j].Files
			}
			return info.Categories[i].Label < info.Categories[j].Label
		})
	}
	return info
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

// isEmptyDataInventory reports a directory carrying no files at all (only
// empty directories, or nothing).
func isEmptyDataInventory(inv dataInventory) bool {
	return !inv.exists || inv.files == 0
}

// isTransientDataInventory reports a tree whose files are all runtime locks
// or meaningless temp files. Such a target can be replaced without backup.
func isTransientDataInventory(inv dataInventory) bool {
	if !inv.exists || inv.files == 0 {
		return false
	}
	for _, entry := range inv.entries {
		if entry.dir {
			continue
		}
		if workspaceDataRuntimeLock(entry.rel) {
			continue
		}
		base := strings.ToLower(filepath.Base(entry.rel))
		if strings.HasSuffix(base, ".tmp") || strings.Contains(base, ".tmp.") || strings.HasPrefix(base, "~$") {
			continue
		}
		return false
	}
	return true
}

func nowMillis() int64 { return time.Now().UnixMilli() }
