package turnreview

import (
	"os"

	"datalens/internal/atomfile"
)

// With the exclusive store lock held, these two fixed staging names bound
// crash debris. Body staging contains the sealed representation, not a second
// plain copy. Rename is write-through on Windows; on POSIX also fsync the dir.
func (s *Store) replacePrivate(stage, dest string, b []byte) error {
	if e := removeBody(stage); e != nil {
		return e
	}
	f, e := os.OpenFile(stage, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	defer os.Remove(stage)
	_, we := f.Write(b)
	if we == nil {
		we = f.Sync()
	}
	ce := f.Close()
	if we != nil {
		return we
	}
	if ce != nil {
		return ce
	}
	if e = atomfile.Replace(stage, dest); e != nil {
		return e
	}
	return syncDir(s.root)
}
