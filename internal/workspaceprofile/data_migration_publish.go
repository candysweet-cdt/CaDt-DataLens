// Publishes only into a verified parent of the managed .cadt directory.
// No application-controlled read or write targets the published copy until
// the profile revision commits. Old and interrupted copies are never deleted.
package workspaceprofile

import (
	"context"
	"errors"
	"os"
	"path/filepath"
)

func openOrdinaryChild(parent *os.Root, name string) (*os.Root, error) {
	info, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if info.Mode().Type() != os.ModeDir {
		return nil, ErrDataUnsafe
	}
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	opened, err := child.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		_ = child.Close()
		return nil, ErrDataChanged
	}
	return child, nil
}

func mkdirOrdinaryChild(root *os.Root, name string) (*os.Root, error) {
	if err := root.Mkdir(name, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	return openOrdinaryChild(root, name)
}

func (m *DataMigrator) dataTargetParent(dst DataRoots) (*os.Root, error) {
	if dst.Location == DataInProject {
		root, exists, err := ordinaryDataRoot(dst.ProjectRoot)
		if err == nil && !exists {
			err = ErrDataChanged
		}
		return root, err
	}
	if dst.Location != DataInApp || !validDataID(dst.WorkspaceID) {
		return nil, ErrUnavailable
	}
	app, exists, err := ordinaryDataRoot(m.store.Root)
	if err != nil || !exists {
		return nil, ErrUnavailable
	}
	defer app.Close()
	workspaces, err := mkdirOrdinaryChild(app, "workspaces")
	if err != nil {
		return nil, err
	}
	defer workspaces.Close()
	return mkdirOrdinaryChild(workspaces, dst.WorkspaceID)
}

func (m *DataMigrator) stageAndPublish(ctx context.Context, ticket string, src, dst DataRoots, inv dataInventory) error {
	from, exists, err := ordinaryDataRoot(src.WorkspaceDataRoot)
	if err != nil || !exists {
		return ErrDataChanged
	}
	defer from.Close()
	target, err := m.dataTargetParent(dst)
	if err != nil {
		return err
	}
	defer target.Close()
	if filepath.Base(dst.WorkspaceDataRoot) != ".cadt" {
		return ErrDataUnsafe
	}
	if _, err := target.Lstat(".cadt"); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			return ErrDataCollision
		}
		return err
	}
	temporary := ".cadt-incoming-" + ticket
	if err := target.Mkdir(temporary, 0o700); err != nil {
		return err
	}
	cleanup := func() {
		_ = target.RemoveAll(temporary)
	}
	stage, err := openOrdinaryChild(target, temporary)
	if err != nil {
		cleanup()
		return err
	}
	if err := stageDataInventory(ctx, from, stage, inv); err != nil {
		_ = stage.Close()
		cleanup()
		return err
	}
	actual, checkErr := inventoryDataAt(ctx, stage)
	closeErr := stage.Close()
	if err := errors.Join(checkErr, closeErr); err != nil {
		cleanup()
		return err
	}
	if !sameInventory(actual, inv) {
		cleanup()
		return ErrDataChanged
	}
	if err := ctx.Err(); err != nil {
		cleanup()
		return err
	}
	if err := m.maybeFail("after-stage"); err != nil {
		cleanup()
		return err
	}
	if _, err := target.Lstat(".cadt"); !errors.Is(err, os.ErrNotExist) {
		cleanup()
		if err == nil {
			return ErrDataCollision
		}
		return err
	}
	// Both names are relative to the same owned parent. Windows will not
	// replace a destination directory; on Unix an existing nonempty dir
	// also fails. The cooperative project lease covers peer DataLens writers.
	if err := target.Rename(temporary, ".cadt"); err != nil {
		cleanup()
		return err
	}
	return nil
}

// WithWorkspaceData holds the same cross-process workspace lease across
// resolution and the caller's entire managed write, not only path calculation.
// Intended for trusted hosts; it is not a generic app-data access binding.
func (m *DataMigrator) WithWorkspaceData(ctx context.Context, project string, use func(DataRoots) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !filepath.IsAbs(project) || use == nil {
		return ErrInvalid
	}
	initial, err := m.store.ResolveDataRoots(project)
	if err != nil {
		return err
	}
	owner, err := inspectDir(initial.ProjectRoot)
	if err != nil {
		return err
	}
	app, err := inspectDir(m.store.Root)
	if err != nil {
		return err
	}
	release, err := m.lockData(owner, app, true)
	if err != nil {
		return err
	}
	defer release()
	if err := ctx.Err(); err != nil {
		return err
	}
	roots, err := m.store.ResolveDataRoots(project)
	if err != nil {
		return err
	}
	current, err := inspectDir(roots.ProjectRoot)
	if err != nil || !os.SameFile(owner.info, current.info) || localKey(owner.canonical) != localKey(current.canonical) {
		return ErrDataChanged
	}
	return use(roots)
}
