package watch

import (
	"datalens/internal/pathkey"
	"os"
	"path/filepath"
	"sync"
)

const memberDirectoriesPerWindow = 12
const memberDirectoriesTotal = 48

// MemberDirectory is created by a configuration-aware caller, never directly
// from renderer arguments. The key sent back to Wails is an opaque token.
// The canonical path and file identity are not emitted, and a native handle
// must be proved against both before its first event read.
type MemberDirectory struct {
	Directory string
	Identity  os.FileInfo
	Token     string
}

type memberWatchDirectory struct {
	dir      MemberDirectory
	owners   map[string]string
	stop     chan struct{}
	done     chan struct{}
	stopping bool
	ready    bool
}

// members is separate from workspace and document ownership. Closing a
// member never affects editor-documents, the main project, Git or wipe guards.
type memberWatches struct {
	mu     sync.Mutex
	dirs   map[string]*memberWatchDirectory
	epochs map[string]int
	closed bool
}

// SetWorkspaceMemberDirectories replaces a window's batch of exact-directory
// watches. Copies of the same live directory share a native handle, not a
// renderer identity. An older RPC cannot register watches after a newer root,
// collapse or refresh request. Admission never waits on a reader.
func SetWorkspaceMemberDirectories(w *Watcher, owner string, epoch int, requested []MemberDirectory, alive func() bool) []string {
	if w == nil || !Supported() || owner == "" || epoch <= 0 || len(requested) > memberDirectoriesPerWindow {
		return nil
	}
	m := &w.members
	m.mu.Lock()
	var joined []memberWatchNotice
	defer func() {
		m.mu.Unlock()
		for _, event := range joined {
			w.emit("resource-changed", event)
		}
	}()
	if m.closed || (alive != nil && !alive()) || epoch <= m.epochs[owner] {
		return nil
	}
	if m.epochs == nil {
		m.epochs = make(map[string]int)
		m.dirs = make(map[string]*memberWatchDirectory)
	}
	m.epochs[owner] = epoch
	accepted := make([]string, 0, len(requested))
	keep := make(map[string]struct{}, len(requested))
	tokens := make(map[string]struct{}, len(requested))
	for _, d := range requested {
		key := pathkey.Fold(d.Directory)
		if key == "" || !filepath.IsAbs(d.Directory) || d.Identity == nil || !d.Identity.IsDir() ||
			len(d.Token) == 0 || len(d.Token) > 120 {
			continue
		}
		if _, exists := tokens[d.Token]; exists {
			continue
		}
		tokens[d.Token] = struct{}{}
		if _, exists := keep[key]; exists {
			continue
		}
		if slot := m.dirs[key]; slot != nil {
			if slot.stopping || !os.SameFile(slot.dir.Identity, d.Identity) {
				continue
			}
			// A second window did not participate in the first native
			// ready event. Refresh once after attaching to a ready reader
			// so a change between its initial browse and registration
			// is not lost. Retained tokens are not refreshed again.
			if slot.ready && slot.owners[owner] != d.Token {
				joined = append(joined, memberWatchNotice{"workspace-member-directory", d.Token, owner, epoch, true})
			}
			slot.owners[owner] = d.Token
		} else {
			if len(m.dirs) >= memberDirectoriesTotal {
				continue
			}
			slot = &memberWatchDirectory{dir: d, owners: map[string]string{owner: d.Token}, stop: make(chan struct{}), done: make(chan struct{})}
			m.dirs[key] = slot
			go w.runWorkspaceMemberDirectory(key, slot)
		}
		keep[key] = struct{}{}
		accepted = append(accepted, d.Token)
	}
	for key, slot := range m.dirs {
		if _, ok := keep[key]; !ok {
			delete(slot.owners, owner)
			slot.stopIfUnused()
		}
	}
	return accepted
}

func (s *memberWatchDirectory) stopIfUnused() {
	if len(s.owners) == 0 && !s.stopping {
		s.stopping = true
		close(s.stop)
	}
}

func ReleaseWorkspaceMemberDirectories(w *Watcher, owner string) {
	if w == nil || owner == "" {
		return
	}
	m := &w.members
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.epochs, owner)
	for _, slot := range m.dirs {
		delete(slot.owners, owner)
		slot.stopIfUnused()
	}
}

func (w *Watcher) closeWorkspaceMemberDirectories() {
	m := &w.members
	m.mu.Lock()
	m.closed = true
	clear(m.epochs)
	for _, slot := range m.dirs {
		clear(slot.owners)
		slot.stopIfUnused()
	}
	m.mu.Unlock()
}

type memberWatchNotice struct {
	Kind  string `json:"kind"`
	Token string `json:"token"`
	Owner string `json:"owner"`
	Epoch int    `json:"epoch"`
	Live  bool   `json:"live"`
}

func (w *Watcher) runWorkspaceMemberDirectory(key string, slot *memberWatchDirectory) {
	m := &w.members
	defer close(slot.done)
	notices := func(live bool) {
		m.mu.Lock()
		var targets []memberWatchNotice
		if m.dirs[key] == slot && !slot.stopping && !m.closed {
			// The same lock both marks a usable reader and takes the first
			// owner snapshot. A joining owner is in this fanout or gets a
			// joined hint from SetWorkspaceMemberDirectories, never both.
			slot.ready = live
			for owner, token := range slot.owners {
				targets = append(targets, memberWatchNotice{"workspace-member-directory", token, owner, m.epochs[owner], live})
			}
		}
		m.mu.Unlock()
		for _, event := range targets {
			w.emit("resource-changed", event)
		}
	}
	// No names or absolute paths are forwarded. An overflow is equivalent
	// to a changed directory. Reuse the existing periodic event coalescer,
	// with no file or directory scanning and no polling to reopen a slot.
	batch := newEventBatcher(func(watchBatch) { notices(true) })
	err := watchMemberDirectory(slot.dir, slot.stop, func(events []watchEvent, overflow bool) {
		if overflow || len(events) > 0 {
			batch.add(nil, true)
		}
	}, func() { batch.add(nil, true) })
	// Detach the expired native slot before sending failures. Otherwise an
	// RPC can be acknowledged on this old slot after the failure fanout was
	// captured and then lose its subscription without a failure notice.
	m.mu.Lock()
	var failed []memberWatchNotice
	if m.dirs[key] == slot {
		if err != nil && !slot.stopping && !m.closed {
			for owner, token := range slot.owners {
				failed = append(failed, memberWatchNotice{"workspace-member-directory", token, owner, m.epochs[owner], false})
			}
		}
		delete(m.dirs, key)
	}
	m.mu.Unlock()
	batch.stop()
	for _, event := range failed {
		w.emit("resource-changed", event)
	}
}
