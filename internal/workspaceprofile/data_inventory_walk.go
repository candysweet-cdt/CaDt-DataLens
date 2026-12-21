// Page directory enumeration so an oversized directory fails at our own
// budget instead of making WalkDir load and sort all of its entries.
package workspaceprofile

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
)

type pendingDataDirectory struct {
	name string
	info fs.FileInfo
}

func walkDataTree(ctx context.Context, root *os.Root, visit func(string, fs.FileInfo) (bool, error)) error {
	info, err := root.Stat(".")
	if err != nil {
		return err
	}
	dirs := []pendingDataDirectory{{".", info}}
	count := 0
	for offset := 0; offset < len(dirs); offset++ {
		d := dirs[offset]
		err := walkOneDataDirectory(ctx, root, d, func(name string, info fs.FileInfo) error {
			count++
			if count > maxDataMigrationEntries || len(name) > 1024 {
				return ErrDataBudget
			}
			deeper, err := visit(name, info)
			if deeper && err == nil {
				dirs = append(dirs, pendingDataDirectory{name, info})
			}
			return err
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func walkOneDataDirectory(ctx context.Context, root *os.Root, dir pendingDataDirectory, visit func(string, fs.FileInfo) error) error {
	f, err := root.Open(filepath.FromSlash(dir.name))
	if err != nil {
		return err
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || current.Mode().Type() != os.ModeDir || !os.SameFile(dir.info, current) {
		return ErrDataChanged
	}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		page, end := f.ReadDir(128)
		for _, ent := range page {
			if ent.Name() == "." || ent.Name() == ".." {
				return ErrDataUnsafe
			}
			name := path.Join(dir.name, ent.Name())
			info, err := root.Lstat(filepath.FromSlash(name))
			if err != nil {
				return err
			}
			if err := visit(name, info); err != nil {
				return err
			}
		}
		if errors.Is(end, io.EOF) {
			return nil
		}
		if end != nil {
			return end
		}
		if len(page) == 0 {
			return ErrDataChanged
		}
	}
}
