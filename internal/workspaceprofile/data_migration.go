// Coordinates one explicitly confirmed data move. Profile state remains the
// source of truth, including after a crash between publication and profile CAS.
package workspaceprofile

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"datalens/internal/atomfile"
)

const (
	maxDataProposals = 32
	dataTicketTTL    = 5 * time.Minute
)

// DataMoveRequest describes an existing profile; it is not an execution grant.
type DataMoveRequest struct {
	ID       string       `json:"id"`
	Revision int          `json:"revision"`
	Location DataLocation `json:"location"`
}

// DataMovePreview contains data for the human confirmation surface only.
type DataMovePreview struct {
	Ticket    string `json:"ticket"`
	From      string `json:"from"`
	To        string `json:"to"`
	Files     int    `json:"files"`
	Bytes     int64  `json:"bytes"`
	Retained  bool   `json:"retained"`
	AdoptCopy bool   `json:"adoptCopy"`
	// ReservedID 是新建工作区时预留的应用数据容器 ID；已有工作区的迁移票据为空。
	ReservedID string `json:"reservedId,omitempty"`
	// Adopt 表示主目录里确实有数据，需要用户明确选择「迁移」还是「保留在主目录」。
	Adopt bool `json:"adopt,omitempty"`

	// Target state classification for the confirmation UI.
	Status       string            `json:"status,omitempty"`
	Notice       string            `json:"notice,omitempty"`
	CanReplace   bool              `json:"canReplace,omitempty"`
	CanUseTarget bool              `json:"canUseTarget,omitempty"`
	Source       DataSummary       `json:"source"`
	Target       DataSummary       `json:"target"`
	RetainedAt   int64             `json:"retainedAt,omitempty"`
	Conflict     *DataConflictInfo `json:"conflict,omitempty"`
}

type pendingDataMove struct {
	request DataMoveRequest
	owner   string
	until   time.Time
	src     DataRoots
	dst     DataRoots
	from    dataInventory
	to      dataInventory
	major   dirIdentity
	anchors dataMoveAnchors
	// 下面三个字段只用于「新建工作区 + 数据迁移」票据；
	// 已有工作区的位置切换票据保持零值。
	newProfile bool
	reservedID string
	draft      SaveRequest

	status     string
	decision   string
	retainedAt int64
}

// duplicateKey 标识「同一 owner 的同一份待确认提案」，用于同一 owner 再次准备
// 时替换旧票据，避免确认界面同时挂着两份提案。
func (p pendingDataMove) duplicateKey() string {
	if p.newProfile {
		return "new:" + p.reservedID
	}
	return "move:" + p.request.ID
}

type dataMoveJournal struct {
	ID       string
	Revision int
	From     DataLocation
	To       DataLocation
	Ticket   string
	State    string
	Digest   string
}

// DataQuiesce must stop or refuse in-flight workspace data work and keep that
// block until release. It must not wait for a writer that needs this lease.
// Individual services must participate; this worker does
// not confer permission to migrate while legacy writers are still active.
type DataQuiesce func(context.Context, DataRoots) (release func(), err error)

// DataMigrator owns short-lived in-memory receipts. There is no automatic retry
// or startup data move, and none of these methods are Wails tools.
type DataMigrator struct {
	store    Store
	quiesce  DataQuiesce
	lockOpen DataFileLease
	mu       sync.Mutex
	tickets  map[string]pendingDataMove
	imports  map[string]pendingDataLifecycle
	now      func() time.Time
	// testFail is an internal failure-injection seam for transaction tests.
	testFail func(stage string) error
}

func NewDataMigrator(store Store, quiesce DataQuiesce, lockOpen DataFileLease) *DataMigrator {
	return &DataMigrator{store: store, quiesce: quiesce, lockOpen: lockOpen,
		tickets: make(map[string]pendingDataMove), imports: make(map[string]pendingDataLifecycle), now: time.Now}
}

func (m *DataMigrator) current(req DataMoveRequest) (DataRoots, DataRoots, dataMoveAnchors, error) {
	if req.Revision < 1 || !validDataID(req.ID) || (req.Location != DataInApp && req.Location != DataInProject) {
		return DataRoots{}, DataRoots{}, dataMoveAnchors{}, ErrInvalid
	}
	state, err := m.store.loadStorageCatalog()
	if err != nil {
		return DataRoots{}, DataRoots{}, dataMoveAnchors{}, err
	}
	for _, item := range state.Workspaces {
		if item.ID != req.ID {
			continue
		}
		if item.Revision != req.Revision {
			return DataRoots{}, DataRoots{}, dataMoveAnchors{}, ErrConflict
		}
		major, _ := member(item, item.Major)
		src, srcErr := resolveDataPolicy(m.store.Root, major.Path, state)
		dst, dstErr := locationRoots(m.store.Root, major.Path, item.ID, req.Location)
		if err := errors.Join(srcErr, dstErr); err != nil {
			return DataRoots{}, DataRoots{}, dataMoveAnchors{}, err
		}
		if src.Location == dst.Location {
			return DataRoots{}, DataRoots{}, dataMoveAnchors{}, ErrInvalid
		}
		physical, err := inspectDir(major.Path)
		if err != nil {
			return DataRoots{}, DataRoots{}, dataMoveAnchors{}, err
		}
		if localKey(physical.path) != localKey(physical.canonical) {
			return DataRoots{}, DataRoots{}, dataMoveAnchors{}, ErrDataUnsafe
		}
		app, err := inspectDir(m.store.Root)
		if err != nil {
			return DataRoots{}, DataRoots{}, dataMoveAnchors{}, err
		}
		if overlaps, err := dirsOverlap(physical, app); err != nil || overlaps {
			return DataRoots{}, DataRoots{}, dataMoveAnchors{}, ErrDataUnsafe
		}
		return src, dst, dataMoveAnchors{major: physical, app: app}, nil
	}
	return DataRoots{}, DataRoots{}, dataMoveAnchors{}, ErrConflict
}

func (m *DataMigrator) profileFor(req DataMoveRequest) (Profile, error) {
	state, err := m.store.loadStorageCatalog()
	if err != nil {
		return Profile{}, err
	}
	for _, item := range state.Workspaces {
		if item.ID == req.ID {
			if item.Revision != req.Revision {
				return Profile{}, ErrConflict
			}
			return item, nil
		}
	}
	return Profile{}, ErrConflict
}

// Prepare reads only after component-boundary validation. Cancelling or an
// expired proposal never writes the profile or data files.
func (m *DataMigrator) Prepare(ctx context.Context, owner string, req DataMoveRequest) (DataMovePreview, error) {
	if owner == "" || ctx.Err() != nil || m.quiesce == nil {
		return DataMovePreview{}, ErrUnavailable
	}
	src, dst, anchors, err := m.current(req)
	if err != nil {
		return DataMovePreview{}, err
	}
	profile, err := m.profileFor(req)
	if err != nil {
		return DataMovePreview{}, err
	}
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return DataMovePreview{}, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return DataMovePreview{}, err
	}
	source, err := inventoryData(ctx, src.WorkspaceDataRoot)
	if err != nil {
		return DataMovePreview{}, err
	}
	target, err := inventoryData(ctx, dst.WorkspaceDataRoot)
	if err != nil {
		return DataMovePreview{}, err
	}
	record := findDataRecord(&history, profile.ID)
	status, notice, retainedAt := classifyDataTarget(profile, dst.WorkspaceDataRoot, source, target, record, &history, catalog, m.store.Root)
	preview := DataMovePreview{
		From: src.WorkspaceDataRoot, To: dst.WorkspaceDataRoot, Files: source.files, Bytes: source.bytes,
		Retained: source.exists, AdoptCopy: status == "identical",
		Status: status, Notice: notice, Source: summaryOfInventory(source), Target: summaryOfInventory(target),
		RetainedAt: retainedAt,
	}
	switch status {
	case "retained", "conflict", "unknown":
		preview.CanReplace = true
		preview.CanUseTarget = status == "retained" || status == "conflict"
		if status != "retained" {
			diff := diffInventories(source, target)
			diff.Status = status
			diff.Notice = notice
			diff.RetainedAt = retainedAt
			diff.ModifiedSinceRetained = status == "conflict"
			preview.Conflict = &diff
		}
	case "transient":
		preview.CanReplace = true
	case "identical", "ready", "empty":
		// No confirmation choice is needed; the migration modal still confirms.
	case "foreign":
		preview.CanReplace = false
		preview.CanUseTarget = false
	}
	ticket, err := m.storeTicket(owner, pendingDataMove{request: req, src: src,
		dst: dst, from: source, to: target, anchors: anchors, status: status, retainedAt: retainedAt})
	if err != nil {
		return DataMovePreview{}, err
	}
	preview.Ticket = ticket
	return preview, nil
}

// Choose records the explicit side the user selected for a conflicting or
// retained target before Apply may replace or adopt it.
func (m *DataMigrator) Choose(owner, ticket, decision string) error {
	if decision != "current" && decision != "target" {
		return ErrInvalid
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.tickets[ticket]
	if !ok || p.owner != owner || !m.now().Before(p.until) || p.newProfile {
		return ErrConflict
	}
	if p.status == "foreign" {
		return ErrDataForeign
	}
	if decision == "target" && p.status != "retained" && p.status != "conflict" {
		return ErrDataCollision
	}
	if decision == "current" && p.status == "identical" {
		return ErrInvalid
	}
	p.decision = decision
	m.tickets[ticket] = p
	return nil
}

// storeTicket 记录一张待确认票据。票据一次性消费，TTL 到期即失效。
func (m *DataMigrator) storeTicket(owner string, p pendingDataMove) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	for key, item := range m.tickets {
		if !now.Before(item.until) || item.owner == owner && item.duplicateKey() == p.duplicateKey() {
			delete(m.tickets, key)
		}
	}
	if len(m.tickets) >= maxDataProposals {
		return "", ErrDataBusy
	}
	p.owner = owner
	p.until = now.Add(dataTicketTTL)
	ticket := mint("dm-")
	m.tickets[ticket] = p
	return ticket, nil
}

// IsNewProfileTicket 判断票据是不是「新建工作区 + 数据迁移」票据。
// 它只读不消费；真正执行仍由 Apply 或 ApplyNew 一次性消费票据。
func (m *DataMigrator) IsNewProfileTicket(owner, ticket string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.tickets[ticket]
	return ok && p.owner == owner && p.newProfile
}

func (m *DataMigrator) Cancel(owner, ticket string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if p, ok := m.tickets[ticket]; ok && p.owner == owner {
		delete(m.tickets, ticket)
	}
	if p, ok := m.imports[ticket]; ok && p.owner == owner {
		delete(m.imports, ticket)
	}
}

func (m *DataMigrator) claim(owner, ticket string) (pendingDataMove, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.tickets[ticket]
	if !ok || p.owner != owner {
		return pendingDataMove{}, false
	}
	delete(m.tickets, ticket)
	return p, m.now().Before(p.until)
}

func (m *DataMigrator) Apply(ctx context.Context, owner, ticket string) (Profile, error) {
	p, ok := m.claim(owner, ticket)
	if !ok || ctx.Err() != nil {
		return Profile{}, ErrConflict
	}
	if p.newProfile {
		// 新建工作区的票据由 ApplyNew 执行：它要发布数据副本再写配置。
		return Profile{}, ErrConflict
	}
	release, err := m.lockData(p.anchors.major, p.anchors.app, true)
	if err != nil {
		return Profile{}, err
	}
	defer release()
	quiesced, err := m.quiesce(ctx, p.src)
	if err != nil {
		return Profile{}, err
	}
	if quiesced == nil {
		return Profile{}, ErrDataBusy
	}
	defer quiesced()
	return m.applyHeld(ctx, ticket, p)
}

func (m *DataMigrator) saveMigrationIntent(record MigrationRecord) error {
	return m.store.updateHistory(func(state *DataHistory) (bool, error) {
		upsertMigrationRecord(state, record)
		return true, nil
	})
}

// finishMigration records the outcome. Post-commit history failures are
// ignored: the profile CAS is authoritative and a stale ledger must not turn
// a successful move into a retry (which would report a conflict).
func (m *DataMigrator) finishMigration(record MigrationRecord, state string, opErr error,
	saved Profile, src, dst DataRoots, result, retained DataSummary, backupID string) {
	record.State = state
	record.FinishedAt = m.now().UnixMilli()
	if opErr != nil {
		record.Error = opErr.Error()
	}
	record.BackupID = backupID
	record.ResultLocation = dst.Location
	record.ResultRoot = dst.WorkspaceDataRoot
	record.ResultSummary = result
	if state == "committed" || state == "failed" {
		record.TempPath = ""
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
			active.CurrentLocation = dst.Location
			active.CurrentRoot = dst.WorkspaceDataRoot
			active.LastRevision = saved.Revision
			active.CurrentSummary = result
			active.Removed = false
			active.RemovedAt = 0
			if retained.Exists {
				active.Retained = &RetainedCopy{Location: src.Location, Root: src.WorkspaceDataRoot,
					Summary: retained, CapturedAt: record.FinishedAt, WorkspaceID: saved.ID}
			} else {
				active.Retained = nil
			}
			upsertDataRecord(history, active)
		}
		if len(history.Migrations) > maxDataMigrations {
			history.Migrations = append([]MigrationRecord{}, history.Migrations[len(history.Migrations)-maxDataMigrations:]...)
		}
		return true, nil
	})
}

func (m *DataMigrator) applyHeld(ctx context.Context, ticket string, p pendingDataMove) (Profile, error) {
	src, dst, anchors, err := m.current(p.request)
	if err != nil {
		return Profile{}, err
	}
	if !os.SameFile(anchors.major.info, p.anchors.major.info) || !os.SameFile(anchors.app.info, p.anchors.app.info) ||
		src != p.src || dst != p.dst {
		return Profile{}, ErrConflict
	}
	profile, err := m.profileFor(p.request)
	if err != nil {
		return Profile{}, err
	}
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return Profile{}, err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return Profile{}, err
	}
	from, err := inventoryData(ctx, src.WorkspaceDataRoot)
	if err != nil {
		return Profile{}, err
	}
	to, err := inventoryData(ctx, dst.WorkspaceDataRoot)
	if err != nil {
		return Profile{}, err
	}
	if !sameInventory(from, p.from) || !sameInventory(to, p.to) {
		return Profile{}, ErrDataChanged
	}
	record := findDataRecord(&history, profile.ID)
	status, _, retainedAt := classifyDataTarget(profile, dst.WorkspaceDataRoot, from, to, record, &history, catalog, m.store.Root)
	if status != p.status || retainedAt != p.retainedAt {
		return Profile{}, ErrDataChanged
	}
	decision := p.decision
	switch status {
	case "foreign":
		return Profile{}, ErrDataForeign
	case "retained", "conflict", "unknown":
		if decision == "" {
			return Profile{}, ErrDataCollision
		}
		if decision == "target" && status != "retained" && status != "conflict" {
			return Profile{}, ErrDataCollision
		}
	case "ready", "identical", "empty", "transient":
		if decision == "target" {
			return Profile{}, ErrInvalid
		}
	}
	now := m.now().UnixMilli()
	journal := dataMoveJournal{ID: p.request.ID, Revision: p.request.Revision, From: src.Location,
		To: dst.Location, Ticket: ticket, State: "prepared", Digest: from.digest}
	journalPath, err := m.writeDataIntent(journal)
	if err != nil {
		return Profile{}, err
	}
	major, _ := member(profile, profile.Major)
	targetParent := filepath.Dir(dst.WorkspaceDataRoot)
	migration := MigrationRecord{
		ID: ticket, WorkspaceID: profile.ID, WorkspaceName: profile.Name,
		From: src.Location, To: dst.Location, FromRoot: src.WorkspaceDataRoot, ToRoot: dst.WorkspaceDataRoot,
		State: "prepared", StartedAt: now, Source: summaryOfInventory(from),
		TempPath: filepath.Join(targetParent, ".cadt-incoming-"+ticket), Decision: decision,
	}
	if to.exists {
		beforeSummary := summaryOfInventory(to)
		migration.TargetBefore = &beforeSummary
	}
	if err := m.saveMigrationIntent(migration); err != nil {
		_ = os.Remove(journalPath)
		return Profile{}, err
	}
	journalReady := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		freshSrc, freshDst, freshAnchors, refreshErr := m.current(p.request)
		if refreshErr != nil {
			return refreshErr
		}
		if !os.SameFile(freshAnchors.major.info, p.anchors.major.info) || !os.SameFile(freshAnchors.app.info, p.anchors.app.info) ||
			freshSrc != src || freshDst != dst {
			return ErrDataChanged
		}
		journal.State = "verified"
		return putDataJournal(journalPath, journal)
	}
	commit := func() (Profile, error) {
		if err := journalReady(); err != nil {
			return Profile{}, err
		}
		if err := ctx.Err(); err != nil {
			return Profile{}, err
		}
		saved, err := m.commitDataLocation(p.request, src)
		if err == nil {
			journal.State = "committed"
			_ = putDataJournal(journalPath, journal)
		}
		return saved, err
	}
	summaryFrom := summaryOfInventory(from)
	summaryEmpty := DataSummary{}
	if !from.exists {
		summaryFrom = summaryEmpty
	}

	// 1. Identical target: adopt the verified copy, no file write.
	if status == "identical" {
		saved, err := commit()
		if err != nil {
			m.finishMigration(migration, "failed", err, Profile{}, src, dst, summaryEmpty, summaryFrom, "")
			return Profile{}, err
		}
		m.finishMigration(migration, "committed", nil, saved, src, dst, summaryOfInventory(from), summaryFrom, "")
		return saved, nil
	}

	// 2. Target does not exist: ordinary publish, source retained.
	if status == "ready" {
		before, checkErr := inventoryData(ctx, dst.WorkspaceDataRoot)
		if checkErr != nil {
			return Profile{}, checkErr
		}
		if before.exists {
			return Profile{}, ErrDataChanged
		}
		if from.exists {
			if err := m.stageAndPublish(ctx, ticket, src, dst, from); err != nil {
				m.finishMigration(migration, migrationFailureState(migration.TempPath), err, Profile{}, src, dst, summaryEmpty, summaryFrom, "")
				_ = os.Remove(journalPath)
				return Profile{}, err
			}
		}
		checkedSrc, err := inventoryData(ctx, src.WorkspaceDataRoot)
		if err != nil {
			return Profile{}, err
		}
		checkedDst, err := inventoryData(ctx, dst.WorkspaceDataRoot)
		if err != nil {
			return Profile{}, err
		}
		if !sameInventory(checkedSrc, from) || (from.exists && !sameInventory(checkedDst, from)) {
			m.finishMigration(migration, "failed", ErrDataChanged, Profile{}, src, dst, summaryEmpty, summaryFrom, "")
			return Profile{}, ErrDataChanged
		}
		saved, err := commit()
		if err != nil {
			m.finishMigration(migration, "failed", err, Profile{}, src, dst, summaryOfInventory(from), summaryFrom, "")
			return Profile{}, err
		}
		result := summaryOfInventory(from)
		if !from.exists {
			result = DataSummary{}
		}
		m.finishMigration(migration, "committed", nil, saved, src, dst, result, summaryFrom, "")
		return saved, nil
	}

	// 3. Replace/remove an existing target (empty/transient/retained/conflict/unknown).
	if decision == "target" {
		backupID := ""
		if from.exists && from.files > 0 {
			backup, backupErr := m.createDataBackup(ctx, profile.ID, profile.Name, major.Path, src.Location, src.WorkspaceDataRoot, from, "current-source-backup")
			if backupErr != nil {
				m.finishMigration(migration, "failed", backupErr, Profile{}, src, dst, summaryOfInventory(to), summaryFrom, "")
				return Profile{}, backupErr
			}
			backupID = backup.ID
		}
		saved, err := commit()
		if err != nil {
			if backupID != "" {
				m.discardDataBackup(backupID)
			}
			m.finishMigration(migration, "failed", err, Profile{}, src, dst, summaryOfInventory(to), summaryFrom, "")
			return Profile{}, err
		}
		m.finishMigration(migration, "committed", nil, saved, src, dst, summaryOfInventory(to), summaryFrom, backupID)
		return saved, nil
	}

	// decision == "current" (or status empty/transient without a choice).
	backupID := ""
	if to.exists && to.files > 0 {
		reason := "target-backup"
		switch status {
		case "retained", "conflict":
			reason = "retained-replaced"
		case "transient":
			reason = "transient-backup"
		}
		backup, backupErr := m.createDataBackup(ctx, profile.ID, profile.Name, major.Path, dst.Location, dst.WorkspaceDataRoot, to, reason)
		if backupErr != nil {
			m.finishMigration(migration, "failed", backupErr, Profile{}, src, dst, summaryEmpty, summaryFrom, "")
			return Profile{}, backupErr
		}
		backupID = backup.ID
	}
	saved, swapErr := m.swapTargetWithCommit(ctx, ticket, dst, src, from, to.exists, nil, commit)
	if swapErr != nil {
		restored := false
		if after, invErr := inventoryData(ctx, dst.WorkspaceDataRoot); invErr == nil && sameInventory(after, to) {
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
		m.finishMigration(migration, state, swapErr, Profile{}, src, dst, summaryEmpty, summaryFrom, backupID)
		return Profile{}, swapErr
	}
	result := summaryFrom
	m.finishMigration(migration, "committed", nil, saved, src, dst, result, summaryFrom, backupID)
	return saved, nil
}

func migrationFailureState(tempPath string) string {
	if tempPath == "" {
		return "failed"
	}
	if _, err := os.Lstat(tempPath); err == nil {
		return "interrupted"
	}
	return "failed"
}

func (m *DataMigrator) writeDataIntent(journal dataMoveJournal) (string, error) {
	root, ok, err := ordinaryDataRoot(m.store.Root)
	if err != nil || !ok {
		return "", ErrUnavailable
	}
	defer root.Close()
	if err := root.Mkdir(dataMovesDir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	dir := filepath.Join(m.store.Root, dataMovesDir)
	witness, ok, err := ordinaryDataRoot(dir)
	if err != nil || !ok {
		return "", ErrUnavailable
	}
	defer witness.Close()
	path := filepath.Join(dir, journal.Ticket+".json")
	file, err := witness.OpenFile(journal.Ticket+".json", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	return path, putDataJournal(path, journal)
}

func putDataJournal(path string, payload dataMoveJournal) error {
	buf, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return atomfile.WriteFileAtomicMode(path, append(buf, '\n'), 0o600)
}

func (m *DataMigrator) commitDataLocation(req DataMoveRequest, src DataRoots) (saved Profile, err error) {
	err = m.store.update(func(state *catalog) (bool, error) {
		for i, item := range state.Workspaces {
			if item.ID != req.ID {
				continue
			}
			location, e := normalizedDataLocation(item.WorkspaceDataLocation)
			major, ok := member(item, item.Major)
			if e != nil || !ok || item.Revision != req.Revision || location != src.Location ||
				localKey(major.Path) != localKey(src.ProjectRoot) {
				return false, ErrConflict
			}
			item.WorkspaceDataLocation = req.Location
			item.Revision++
			state.Workspaces[i] = item
			saved = item
			return true, nil
		}
		return false, ErrConflict
	})
	return saved, err
}
