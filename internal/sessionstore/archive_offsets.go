package sessionstore

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
)

const (
	archiveIndexEntries = 24
	archivePageBytes    = 8 << 20
	archivePageRows     = 500
	archiveIndexPoints  = 4096
)

type archiveOffsetIndex struct {
	path, generation string
	stride           int
	total            int
	checkpoints      []int64
}

// Per-Store, disposable offsets only (never retain message bodies or open files).
type archiveOffsetCache struct {
	mu      sync.Mutex
	build   sync.Mutex
	entries []*archiveOffsetIndex
}

func (c *archiveOffsetCache) find(path, generation string) *archiveOffsetIndex {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, index := range c.entries {
		if index.path == path && index.generation == generation {
			copy(c.entries[1:i+1], c.entries[:i])
			c.entries[0] = index
			return index
		}
	}
	return nil
}

func (c *archiveOffsetCache) put(index *archiveOffsetIndex) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := len(c.entries) - 1; i >= 0; i-- {
		if c.entries[i].path == index.path {
			c.entries = append(c.entries[:i], c.entries[i+1:]...)
		}
	}
	c.entries = append([]*archiveOffsetIndex{index}, c.entries...)
	if len(c.entries) > archiveIndexEntries {
		c.entries = c.entries[:archiveIndexEntries:archiveIndexEntries]
	}
}

func buildArchiveOffsets(file *os.File, size int64, path, generation string) (*archiveOffsetIndex, error) {
	// Minimum non-empty record is two bytes (a content byte plus newline).
	// Increase the stride for unusually large files, never allocate offsets from disk input counts.
	stride := max(int64(64), size/(2*archiveIndexPoints)+1)
	idx := &archiveOffsetIndex{path: path, generation: generation, stride: int(stride)}
	r := bufio.NewReaderSize(io.NewSectionReader(file, 0, size), 64*1024)
	var start, next int64
	notBlank := false
	for {
		fragment, err := r.ReadSlice('\n')
		next += int64(len(fragment))
		notBlank = notBlank || len(bytes.TrimSpace(fragment)) != 0
		if err == nil {
			if notBlank {
				if idx.total%idx.stride == 0 {
					idx.checkpoints = append(idx.checkpoints, start)
				}
				idx.total++
			}
			start, notBlank = next, false
			continue
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue // no copy of very long lines while creating the offset index
		}
		if errors.Is(err, io.EOF) {
			return idx, nil // torn final line is not a complete JSONL event
		}
		return nil, err
	}
}

func (s *Store) archiveSourceStillCurrent(id, dir, generation string) error {
	if hasVacuumState(dir) || s.gone(id) {
		return errorHistoryChanged
	}
	currentDir, err := s.sessionDir(id)
	if err != nil || currentDir != dir {
		return errorHistoryChanged
	}
	fresh, err := openArchiveSource(filepath.Join(dir, aiSessionArchiveName))
	if err != nil {
		return err
	}
	defer fresh.close()
	if fresh.fingerprint != generation || hasVacuumState(dir) || s.gone(id) {
		return errorHistoryChanged
	}
	return nil
}

func (s *Store) getArchiveOffsets(id, dir, path string, source historySource) (*archiveOffsetIndex, error) {
	if index := s.archiveOffsets.find(path, source.fingerprint); index != nil {
		return index, nil
	}
	// Coalesce cold builds per Store. Hot pages do not take this lock. Do not lock the
	// session writer: large scans can coexist, then fail if the identity changed.
	s.archiveOffsets.build.Lock()
	defer s.archiveOffsets.build.Unlock()
	if index := s.archiveOffsets.find(path, source.fingerprint); index != nil {
		return index, nil
	}
	if err := s.archiveSourceStillCurrent(id, dir, source.fingerprint); err != nil {
		return nil, err
	}
	index, err := buildArchiveOffsets(source.file, source.info.Size(), path, source.fingerprint)
	if err != nil {
		return nil, err
	}
	if err := s.archiveSourceStillCurrent(id, dir, source.fingerprint); err != nil {
		return nil, err
	}
	s.archiveOffsets.put(index)
	return index, nil
}

// readArchiveOffsetPage starts at the nearest sparse checkpoint, never scans EOF
// to compute totals per page. It returns the original, unabridged event payload.
func readArchiveOffsetPage(source historySource, index *archiveOffsetIndex, page *ArchivePage, limit int) error {
	page.Total, page.Generation = index.total, index.generation
	page.NextOffset = page.Offset
	page.Complete = page.Offset >= index.total
	if limit == 0 || page.Complete {
		return nil
	}
	limit = min(limit, archivePageRows)
	checkpoint := page.Offset / index.stride
	off := index.checkpoints[checkpoint]
	reader := bufio.NewReaderSize(io.NewSectionReader(source.file, off, source.info.Size()-off), 64*1024)
	payload := 0
	for n := checkpoint * index.stride; n < index.total && len(page.Events) < limit; {
		// Discard seek-only rows without ever allocating their body. When a single
		// record exceeds the page budget it can occupy its own page, never a partial
		// preview; subsequent records wait. This preserves existing valid giant rows.
		take := n >= page.Offset
		event, nonEmpty, stop, err := scanArchiveEvent(reader, take, archivePageBytes-payload, len(page.Events) == 0)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return errorHistoryChanged
			}
			return err
		}
		if stop {
			break // retry this whole event at nextOffset, not from the middle of the line
		}
		if !nonEmpty {
			continue
		}
		if take {
			page.Events = append(page.Events, event)
			page.NextOffset = n + 1
			payload += len(event)
		}
		n++
		if payload >= archivePageBytes {
			break
		}
	}
	page.Complete = page.NextOffset >= index.total
	return nil
}

func scanArchiveEvent(r *bufio.Reader, take bool, remaining int, allowLarge bool) (event string, nonEmpty, stop bool, err error) {
	var line bytes.Buffer
	for {
		fragment, err := r.ReadSlice('\n')
		if err != nil && !errors.Is(err, bufio.ErrBufferFull) {
			return "", false, false, err
		}
		nonEmpty = nonEmpty || len(bytes.TrimSpace(fragment)) > 0
		if take {
			if !allowLarge && line.Len()+len(fragment) > remaining {
				return "", false, true, nil
			}
			line.Write(fragment)
		}
		if err == nil {
			return string(bytes.TrimSpace(line.Bytes())), nonEmpty, false, nil
		}
	}
}

// When a platform lacks a reliable change stamp, hash the immutable snapshot
// rather than treat same-size/same-mtime replacements as an offset cache hit.
func openArchiveSource(path string) (historySource, error) {
	source, err := openHistorySource(path)
	if err != nil || source.file == nil || source.change != "" {
		return source, err
	}
	h := sha256.New()
	if _, err = io.Copy(h, io.NewSectionReader(source.file, 0, source.info.Size())); err != nil {
		source.close()
		return historySource{}, err
	}
	source.fingerprint = source.fingerprint + ":" + hex.EncodeToString(h.Sum(nil))
	return source, nil
}
