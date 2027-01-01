package turnreview

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"datalens/internal/sessionlock"
)

type entry struct {
	Issuer     string `json:"issuer,omitempty"`
	Owner      string `json:"o"`
	Generation int64  `json:"g"`
	At         int64  `json:"t"`
	Size       int64  `json:"b,omitempty"`
	Digest     string `json:"h,omitempty"`
	Status     string `json:"s"`
	Pinned     bool   `json:"p,omitempty"`
}
type owner struct {
	ClearEpoch uint64 `json:"clearEpoch,omitempty"`
	Explicit   bool   `json:"explicit,omitempty"`
	SessionTag string `json:"id"`
	Deleted    bool   `json:"x,omitempty"`
	High       int64  `json:"h"`
	Policy     Policy `json:"p"`
}
type index struct {
	ClearEpoch uint64           `json:"clearEpoch,omitempty"`
	Deleted    map[string]bool  `json:"removed,omitempty"`
	Version    int              `json:"v"`
	Owners     map[string]owner `json:"owners"`
	Entries    map[string]entry `json:"entries"`
	// Written and fsynced before creating the candidate body. After a crash we
	// only need to clean one well-known orphan, never enumerate the workspace.
	Pending string `json:"pending,omitempty"`
}

func live(e entry) bool { return e.Status == "ready" || e.Status == "partial" }
func boundedRead(p string, limit int64) ([]byte, error) {
	fi, e := os.Lstat(p)
	if e != nil {
		return nil, e
	}
	if !fi.Mode().IsRegular() || fi.Size() > limit {
		return nil, ErrCorrupt
	}
	f, e := os.Open(p)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	b, e := io.ReadAll(io.LimitReader(f, limit+1))
	if int64(len(b)) > limit {
		return nil, ErrCorrupt
	}
	return b, e
}
func (s *Store) path(name string) string { return filepath.Join(s.root, name) }
func (s *Store) body(k string) string    { return s.path(k + ".review") }
func (s *Store) lock() (*sessionlock.FileLock, error) {
	return s.lockWithin(2 * time.Second)
}
func (s *Store) lockWithin(wait time.Duration) (*sessionlock.FileLock, error) {
	if !filepath.IsAbs(s.root) || filepath.Clean(s.root) == filepath.VolumeName(s.root)+string(os.PathSeparator) {
		return nil, ErrInvalid
	}
	if e := os.MkdirAll(s.root, 0700); e != nil {
		return nil, e
	}
	fi, e := os.Lstat(s.root)
	if e != nil {
		return nil, e
	}
	if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || (runtime.GOOS != "windows" && fi.Mode().Perm()&0077 != 0) {
		return nil, ErrInvalid
	}
	return sessionlock.LockFile(s.path(".store.lock"), wait)
}
func (s *Store) load() (*index, error) {
	b, e := boundedRead(s.path("receipts.index"), maxIndex)
	if errors.Is(e, os.ErrNotExist) {
		// A different schema is never silently reset (doing so could drop a
		// revocation barrier). No released turn-review store used this dev format.
		if _, legacy := os.Lstat(s.path("receipts.json")); !errors.Is(legacy, os.ErrNotExist) {
			return nil, ErrCorrupt
		}
		return &index{Version: 1, Owners: map[string]owner{}, Entries: map[string]entry{}, Deleted: map[string]bool{}}, nil
	}
	if e != nil {
		return nil, e
	}
	return decodeIndex(b)
}
func (s *Store) save(i *index) error {
	b, e := encodeIndex(i)
	if e != nil {
		return e
	}
	return s.replacePrivate(s.path(".index-stage"), s.path("receipts.index"), b)
}
func removeBody(p string) error {
	e := os.Remove(p)
	if errors.Is(e, os.ErrNotExist) {
		return nil
	}
	return e
}

func retire(i *index, k, reason string) {
	v := i.Entries[k]
	v.Issuer = ""
	v.Status = reason
	v.Pinned = false
	i.Entries[k] = v
}
func (i *index) ordered(ownerKey string) []string {
	var ks []string
	for k, e := range i.Entries {
		if live(e) && (ownerKey == "" || e.Owner == ownerKey) {
			ks = append(ks, k)
		}
	}
	sort.Slice(ks, func(a, b int) bool {
		x, y := i.Entries[ks[a]], i.Entries[ks[b]]
		if x.Pinned != y.Pinned {
			return !x.Pinned
		}
		if ownerKey == "" && x.At != y.At {
			return x.At < y.At
		}
		if x.Generation != y.Generation {
			return x.Generation < y.Generation
		}
		return ks[a] < ks[b]
	})
	return ks
}
func (i *index) apply(ownerKey string) {
	p := i.Owners[ownerKey].Policy
	n, _ := p.limits()
	keys := i.ordered(ownerKey)
	if !p.History {
		for _, k := range keys {
			v := i.Entries[k]
			if v.Pinned {
				v.Pinned = false
				i.Entries[k] = v
			}
		}
		keys = i.ordered(ownerKey)
	}
	var newest string
	for _, k := range keys {
		if newest == "" || i.Entries[k].Generation > i.Entries[newest].Generation {
			newest = k
		}
	}
	left := len(keys)
	for _, k := range keys {
		if left <= n {
			break
		}
		if k != newest {
			retire(i, k, "superseded")
			left--
		}
	}
}
func (s *Store) collect(i *index, now int64) error {
	changed := false
	if i.Pending != "" {
		if err := removeBody(s.path(".body-stage")); err != nil {
			return err
		}
		if e, ok := i.Entries[i.Pending]; !ok || !live(e) {
			if err := removeBody(s.body(i.Pending)); err != nil {
				return err
			}
		}
		i.Pending = ""
		changed = true
	}
	// A read never refreshes either timestamp or order. Compute logical expiry
	// independently of any worker; cleanup is opportunistic and retryable.
	for k, e := range i.Entries {
		if live(e) {
			_, days := i.Owners[e.Owner].Policy.limits()
			if now >= e.At+int64(days)*86400000 {
				retire(i, k, "expired")
				changed = true
			}
		}
	}
	if changed {
		if err := s.save(i); err != nil {
			return err
		}
	}
	return s.drain(i)
}
func (s *Store) drain(i *index) error {
	dirty := false
	for k, v := range i.Entries {
		if !live(v) && v.Size > 0 {
			if err := removeBody(s.body(k)); err == nil {
				v.Size = 0
				v.Digest = ""
				i.Entries[k] = v
				dirty = true
			}
		}
	}
	if dirty {
		return s.save(i)
	}
	return nil
}
func (s *Store) open() (*sessionlock.FileLock, *index, error) {
	l, e := s.lock()
	if e != nil {
		return nil, nil, e
	}
	i, e := s.load()
	if e == nil {
		e = s.collect(i, s.now().UTC().UnixMilli())
	}
	if e != nil {
		l.Release()
		return nil, nil, e
	}
	return l, i, nil
}
func (i *index) roomForEntry() bool {
	if len(i.Entries) < maxEntries {
		return true
	}
	oldest := ""
	var at int64
	for k, e := range i.Entries {
		if !live(e) && e.Size == 0 && (oldest == "" || e.At < at || (e.At == at && strings.Compare(k, oldest) < 0)) {
			oldest = k
			at = e.At
		}
	}
	if oldest == "" {
		return false
	}
	// A bounded tombstone index must not make an already closed generation
	// eligible for a second, different payload when its tombstone is dropped.
	v := i.Entries[oldest]
	o := i.Owners[v.Owner]
	if v.Generation > o.High {
		o.High = v.Generation
		i.Owners[v.Owner] = o
	}
	delete(i.Entries, oldest)
	return true
}
func (i *index) sizes(own string) (int64, int64) {
	var session, all int64
	for _, v := range i.Entries {
		all += v.Size
		if v.Owner == own {
			session += v.Size
		}
	}
	return session, all
}
