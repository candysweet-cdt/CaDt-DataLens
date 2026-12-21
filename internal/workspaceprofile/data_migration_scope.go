// Scope witnesses keep storage opens relative to a verified physical parent.
// No unclassified caller path is reopened between verification and file copying.
package workspaceprofile

import (
	"context"
	"errors"
	"io/fs"
	"os"
)

type dataMoveAnchors struct {
	major dirIdentity
	app   dirIdentity
}

type dataSide struct {
	parent   *os.Root
	parentID fs.FileInfo
	tree     *os.Root
	treeID   fs.FileInfo
	index    dataInventory
}

func (side dataSide) close() {
	if side.tree != nil {
		_ = side.tree.Close()
	}
	if side.parent != nil {
		_ = side.parent.Close()
	}
}

func sameOptionalIdentity(a, b fs.FileInfo) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return os.SameFile(a, b)
}

func sameDataSide(a, b dataSide) bool {
	return sameOptionalIdentity(a.parentID, b.parentID) && sameOptionalIdentity(a.treeID, b.treeID) &&
		sameInventory(a.index, b.index)
}

func openBoundStorageRoot(id dirIdentity) (*os.Root, error) {
	if id.info == nil || localKey(id.path) != localKey(id.canonical) {
		return nil, ErrDataUnsafe
	}
	root, present, err := ordinaryDataRoot(id.canonical)
	if err != nil {
		return nil, err
	}
	if !present {
		return nil, ErrDataChanged
	}
	actual, err := root.Stat(".")
	if err != nil || !os.SameFile(id.info, actual) {
		_ = root.Close()
		return nil, ErrDataChanged
	}
	return root, nil
}

// The caller owns the returned handle. nil with no error represents an
// app-side parent that has not yet been created; preflight never creates it.
func dataParent(anchors dataMoveAnchors, roots DataRoots, makeDirs bool) (*os.Root, error) {
	if roots.Location == DataInProject {
		return openBoundStorageRoot(anchors.major)
	}
	if roots.Location != DataInApp || !validDataID(roots.WorkspaceID) {
		return nil, ErrUnavailable
	}
	app, err := openBoundStorageRoot(anchors.app)
	if err != nil {
		return nil, err
	}
	defer app.Close()
	open := openOrdinaryChild
	if makeDirs {
		open = mkdirOrdinaryChild
	}
	users, err := open(app, "workspaces")
	if errors.Is(err, os.ErrNotExist) && !makeDirs {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer users.Close()
	child, err := open(users, roots.WorkspaceID)
	if errors.Is(err, os.ErrNotExist) && !makeDirs {
		return nil, nil
	}
	return child, err
}

func openDataSide(ctx context.Context, anchors dataMoveAnchors, roots DataRoots) (dataSide, error) {
	parent, err := dataParent(anchors, roots, false)
	if err != nil || parent == nil {
		return dataSide{}, err
	}
	side, err := inspectDataSide(ctx, parent)
	if err != nil {
		_ = parent.Close()
		return dataSide{}, err
	}
	return side, nil
}

// inspectDataSide borrows the already pinned parent and opens .cadt relative
// to it. It records identities from opened handles, not from Lstat paths.
func inspectDataSide(ctx context.Context, parent *os.Root) (dataSide, error) {
	if parent == nil {
		return dataSide{}, nil
	}
	fi, err := parent.Stat(".")
	if err != nil {
		return dataSide{}, err
	}
	side := dataSide{parent: parent, parentID: fi}
	tree, err := openOrdinaryChild(parent, ".cadt")
	if errors.Is(err, os.ErrNotExist) {
		return side, nil
	}
	if err != nil {
		return dataSide{}, err
	}
	side.tree = tree
	side.treeID, err = tree.Stat(".")
	if err == nil {
		side.index, err = inventoryDataAt(ctx, tree)
	}
	if err != nil {
		_ = tree.Close()
		return dataSide{}, err
	}
	return side, nil
}

func (s dataSide) witness() dataSide {
	return dataSide{parentID: s.parentID, treeID: s.treeID, index: dataInventory{
		exists: s.index.exists, files: s.index.files, bytes: s.index.bytes, digest: s.index.digest,
	}}
}
