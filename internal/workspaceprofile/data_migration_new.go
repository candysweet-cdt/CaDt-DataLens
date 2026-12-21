// Creates a new external-storage workspace without an intermediate state: the
// data copy is published first and the profile is written last, so a failure
// never leaves a visible configuration behind. The reserved workspace id makes
// a retried adoption reuse the same app container instead of a second one.
package workspaceprofile

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
)

// reservedDataWorkspaceID derives a stable id from the major root so that a
// retried adoption reuses the same container instead of creating a second one.
// The digest is not assumed to be unique; the profile CAS is the real guard.
func reservedDataWorkspaceID(major string) string {
	return reservedDataWorkspaceIDAt(major, 0)
}

func reservedDataWorkspaceIDAt(major string, salt int) string {
	input := localKey(major)
	if salt > 0 {
		input += "|" + strconv.Itoa(salt)
	}
	sum := sha256.Sum256([]byte(input))
	return "ws-" + hex.EncodeToString(sum[:16])
}

// freshReservedDataWorkspaceID picks a stable reserved id that does not reuse
// any known workspace id (active, retired, history or backup). Retries after a
// failed profile write therefore keep the same container, while a workspace
// created after removing the old one gets a genuinely new id.
func (m *DataMigrator) freshReservedDataWorkspaceID(major string) (string, error) {
	catalog, err := m.store.loadStorageCatalog()
	if err != nil {
		return "", err
	}
	history, err := m.store.loadHistory()
	if err != nil {
		return "", err
	}
	known := map[string]bool{}
	for _, item := range catalog.Workspaces {
		known[item.ID] = true
	}
	for _, old := range catalog.RetiredDataLocations {
		known[old.WorkspaceID] = true
	}
	for _, record := range history.Records {
		known[record.WorkspaceID] = true
	}
	for _, backup := range history.Backups {
		if backup.WorkspaceID != "" {
			known[backup.WorkspaceID] = true
		}
	}
	for salt := 0; salt < 10000; salt++ {
		id := reservedDataWorkspaceIDAt(major, salt)
		if !known[id] {
			return id, nil
		}
	}
	return "", ErrDataBusy
}

// NewDataMoveRequest describes a workspace that does not exist yet. The draft
// carries the identity of the future profile, so its ID must stay empty.
type NewDataMoveRequest struct {
	Draft    SaveRequest  `json:"draft"`
	Location DataLocation `json:"location"`
}

// PrepareNew reads both sides of a future workspace and records a proposal.
// It writes nothing: no profile, no directory, no data copy.
func (m *DataMigrator) PrepareNew(ctx context.Context, owner string, req NewDataMoveRequest) (DataMovePreview, error) {
	if owner == "" || ctx.Err() != nil || m.quiesce == nil {
		return DataMovePreview{}, ErrUnavailable
	}
	if req.Location != DataInApp {
		return DataMovePreview{}, ErrInvalid
	}
	majorPath, err := draftMajorPath(req.Draft)
	if err != nil {
		return DataMovePreview{}, err
	}
	physical, err := inspectDir(majorPath)
	if err != nil {
		return DataMovePreview{}, err
	}
	if localKey(physical.path) != localKey(physical.canonical) {
		return DataMovePreview{}, fmt.Errorf("请选择主目录的真实位置，而不是链接或短路径：%w", ErrInvalid)
	}
	app, err := inspectDir(m.store.Root)
	if err != nil {
		return DataMovePreview{}, err
	}
	if overlaps, err := dirsOverlap(physical, app); err != nil || overlaps {
		return DataMovePreview{}, ErrDataUnsafe
	}
	reserved, err := m.freshReservedDataWorkspaceID(physical.canonical)
	if err != nil {
		return DataMovePreview{}, err
	}
	src, err := locationRoots(m.store.Root, physical.canonical, "", DataInProject)
	if err != nil {
		return DataMovePreview{}, err
	}
	dst, err := locationRoots(m.store.Root, physical.canonical, reserved, DataInApp)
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
	if target.exists && !sameInventory(source, target) {
		return DataMovePreview{}, ErrDataCollision
	}
	ticket, err := m.storeTicket(owner, pendingDataMove{newProfile: true, reservedID: reserved, draft: req.Draft,
		src: src, dst: dst, from: source, to: target, anchors: dataMoveAnchors{major: physical, app: app}})
	if err != nil {
		return DataMovePreview{}, err
	}
	return DataMovePreview{Ticket: ticket, From: src.WorkspaceDataRoot, To: dst.WorkspaceDataRoot,
		Files: source.files, Bytes: source.bytes, Retained: source.exists, ReservedID: reserved,
		Adopt: source.files > 0}, nil
}

// ApplyNew publishes the confirmed data copy and only then writes the profile.
// The profile write is the last step, so every earlier failure leaves the
// configuration untouched and the retry reuses the same container.
func (m *DataMigrator) ApplyNew(ctx context.Context, owner, ticket string, draft SaveRequest) (Profile, error) {
	p, ok := m.claim(owner, ticket)
	if !ok || ctx.Err() != nil {
		return Profile{}, ErrConflict
	}
	if !p.newProfile {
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
	return m.applyNewHeld(ctx, ticket, p, draft)
}

// applyNewHeld runs under the data lock and the quiesce lease.
func (m *DataMigrator) applyNewHeld(ctx context.Context, ticket string, p pendingDataMove, draft SaveRequest) (Profile, error) {
	physical, err := inspectDir(p.src.ProjectRoot)
	if err != nil {
		return Profile{}, err
	}
	app, err := inspectDir(m.store.Root)
	if err != nil {
		return Profile{}, err
	}
	if !os.SameFile(physical.info, p.anchors.major.info) || !os.SameFile(app.info, p.anchors.app.info) ||
		localKey(physical.canonical) != localKey(p.anchors.major.canonical) {
		return Profile{}, ErrDataChanged
	}
	from, err := inventoryData(ctx, p.src.WorkspaceDataRoot)
	if err != nil {
		return Profile{}, err
	}
	to, err := inventoryData(ctx, p.dst.WorkspaceDataRoot)
	if err != nil {
		return Profile{}, err
	}
	if !sameInventory(from, p.from) || !sameInventory(to, p.to) {
		return Profile{}, ErrDataChanged
	}
	// 另一个窗口可能已经用同一个主目录建好了工作区：直接复用既有结果，
	// 不再发布第二份数据。
	if existing, found, err := m.workspaceForMajor(p.src.ProjectRoot); err != nil {
		return Profile{}, err
	} else if found {
		return existing, nil
	}
	if from.files > 0 {
		if !to.exists {
			// 复制而不是搬移：源副本保留在主目录里。
			if err := m.stageAndPublish(ctx, ticket, p.src, p.dst, from); err != nil {
				return Profile{}, err
			}
		}
		published, err := inventoryData(ctx, p.dst.WorkspaceDataRoot)
		if err != nil {
			return Profile{}, err
		}
		if !sameInventory(published, from) {
			return Profile{}, ErrDataChanged
		}
	}
	return m.applyNewWithHistory(ctx, ticket, p, draft)
}

func (m *DataMigrator) applyNewWithHistory(ctx context.Context, ticket string, p pendingDataMove, draft SaveRequest) (Profile, error) {
	// applyNewHeld already verified both sides before publishing; p.from/p.to
	// remain the verified snapshots for the ledger.
	from, to := p.from, p.to
	now := m.now().UnixMilli()
	name := draft.Name
	if name == "" {
		name = p.draft.Name
	}
	migration := MigrationRecord{
		ID: ticket, WorkspaceID: p.reservedID, WorkspaceName: name,
		From: DataLocation(DataInProject), To: DataInApp, FromRoot: p.src.WorkspaceDataRoot, ToRoot: p.dst.WorkspaceDataRoot,
		State: "prepared", StartedAt: now, Source: summaryOfInventory(from),
		TempPath: filepath.Join(filepath.Dir(p.dst.WorkspaceDataRoot), ".cadt-incoming-"+ticket),
	}
	if to.exists {
		before := summaryOfInventory(to)
		migration.TargetBefore = &before
	}
	if err := m.saveMigrationIntent(migration); err != nil {
		return Profile{}, err
	}
	if existing, found, findErr := m.workspaceForMajor(p.src.ProjectRoot); findErr != nil {
		m.finishMigration(migration, "failed", findErr, Profile{}, p.src, p.dst, DataSummary{}, DataSummary{}, "")
		return Profile{}, findErr
	} else if found {
		m.finishMigration(migration, "failed", ErrConflict, existing, p.src, p.dst, summaryOfInventory(to), summaryOfInventory(from), "")
		return existing, nil
	}
	saved, err := m.saveNewProfile(p, draft)
	if err != nil {
		m.finishMigration(migration, "failed", err, Profile{}, p.src, p.dst, summaryOfInventory(from), summaryOfInventory(from), "")
		return Profile{}, err
	}
	result := summaryOfInventory(from)
	if !from.exists {
		result = DataSummary{}
	}
	m.finishMigration(migration, "committed", nil, saved, p.src, p.dst, result, summaryOfInventory(from), "")
	return saved, nil
}

// saveNewProfile writes the configuration with the reserved id. This is the
// only step of the flow that makes a visible change.
func (m *DataMigrator) saveNewProfile(p pendingDataMove, draft SaveRequest) (Profile, error) {
	if len(draft.Roots) < 1 {
		draft = p.draft
	}
	if draft.ID != "" {
		return Profile{}, ErrInvalid
	}
	majorPath, err := draftMajorPath(draft)
	if err != nil {
		return Profile{}, err
	}
	identity, err := inspectDir(majorPath)
	if err != nil {
		return Profile{}, err
	}
	if localKey(identity.canonical) != localKey(p.src.ProjectRoot) {
		return Profile{}, ErrConflict
	}
	draft.WorkspaceDataLocation = DataInApp
	draft.ExpectedRevision = 0
	return m.store.saveAdopted(draft, p.reservedID)
}

// workspaceForMajor finds the workspace that already owns this project root.
func (m *DataMigrator) workspaceForMajor(major string) (Profile, bool, error) {
	state, err := m.store.loadStorageCatalog()
	if err != nil {
		return Profile{}, false, err
	}
	key := localKey(major)
	for _, item := range state.Workspaces {
		existing, found := member(item, item.Major)
		if found && localKey(existing.Path) == key {
			return item, true, nil
		}
	}
	return Profile{}, false, nil
}

// draftMajorPath returns the major directory of a new workspace draft.
func draftMajorPath(draft SaveRequest) (string, error) {
	if draft.ID != "" || len(draft.Roots) < 1 || draft.MajorIndex < 0 || draft.MajorIndex >= len(draft.Roots) {
		return "", ErrInvalid
	}
	path := draft.Roots[draft.MajorIndex].Path
	if !filepath.IsAbs(path) {
		return "", ErrInvalid
	}
	return filepath.Clean(path), nil
}
