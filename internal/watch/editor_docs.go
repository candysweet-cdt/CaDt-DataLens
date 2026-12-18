package watch

import (
	"datalens/internal/pathkey"
	"path/filepath"
)

const editorDirsPerWindow = 16
const editorDirsTotal = 64

// editorDirectory is shared by all windows. A stopping slot counts against the
// cap until its native handle and last event have drained; close/reopen bursts
// cannot create a second reader on the same directory.
type editorDirectory struct {
	root     string
	owners   map[string]struct{}
	stop     chan struct{}
	stopping bool
}

// SetEditorDirectories reconciles non-recursive watches for open documents.
// alive is checked while holding editorMu; window close removes the registry
// entry before releasing its editor subscriptions. No IO or emit under editorMu.
func SetEditorDirectories(w *Watcher, owner string, dirs []string, alive func() bool) {
	if !Supported() || owner == "" {
		return
	}
	keys := make(map[string]string, editorDirsPerWindow)
	order := make([]string, 0, editorDirsPerWindow)
	for i, path := range dirs {
		if i >= 4*editorDirsPerWindow || len(order) >= editorDirsPerWindow {
			break
		}
		if !filepath.IsAbs(path) || len(path) > 32767 {
			continue
		}
		path = filepath.Clean(path)
		key := pathkey.Fold(path)
		if _, exists := keys[key]; !exists {
			keys[key] = path
			order = append(order, key)
		}
	}
	w.editorMu.Lock()
	defer w.editorMu.Unlock()
	if w.editorClosed || alive != nil && !alive() {
		return
	}
	for key, slot := range w.editorDirs {
		if _, keep := keys[key]; !keep {
			w.releaseEditorDirectoryLocked(slot, owner)
		}
	}
	if w.editorDirs == nil {
		w.editorDirs = make(map[string]*editorDirectory)
	}
	for _, key := range order {
		if slot := w.editorDirs[key]; slot != nil {
			slot.owners[owner] = struct{}{}
		} else if len(w.editorDirs) < editorDirsTotal {
			w.startEditorDirectoryLocked(key, keys[key], map[string]struct{}{owner: {}})
		}
	}
}

func ReleaseEditorDirectories(w *Watcher, owner string) {
	w.editorMu.Lock()
	defer w.editorMu.Unlock()
	for _, slot := range w.editorDirs {
		w.releaseEditorDirectoryLocked(slot, owner)
	}
}

func (w *Watcher) releaseEditorDirectoryLocked(slot *editorDirectory, owner string) {
	delete(slot.owners, owner)
	if len(slot.owners) == 0 && !slot.stopping {
		slot.stopping = true
		close(slot.stop)
	}
}

func (w *Watcher) closeEditorDirectories() {
	w.editorMu.Lock()
	defer w.editorMu.Unlock()
	w.editorClosed = true
	for _, slot := range w.editorDirs {
		clear(slot.owners)
		w.releaseEditorDirectoryLocked(slot, "")
	}
}

func (w *Watcher) startEditorDirectoryLocked(key, root string, owners map[string]struct{}) {
	slot := &editorDirectory{root: root, owners: owners, stop: make(chan struct{})}
	w.editorDirs[key] = slot
	go func() {
		batch := newEventBatcher(func(b watchBatch) {
			w.editorMu.Lock()
			live := w.editorDirs[key] == slot && !slot.stopping && !w.editorClosed
			w.editorMu.Unlock()
			if live {
				w.emit("resource-changed", map[string]any{"kind": "editor-documents", "key": root, "paths": b.Paths, "overflow": b.Overflow})
			}
		})
		err := watchDirectoryScoped(root, false, slot.stop, func(events []watchEvent, overflow bool) {
			batch.add(events, overflow)
		}, func() {
			// Reconcile changes in the gap between OpenFile and the watcher
			// actually issuing the first ReadDirectoryChanges call.
			batch.add(nil, true)
		})
		batch.stop()
		if err != nil {
			w.logf("warn", "文档目录监听已停止（%s）：%v", root, err)
		}
		w.editorMu.Lock()
		defer w.editorMu.Unlock()
		delete(w.editorDirs, key)
		if slot.stopping && !w.editorClosed && len(slot.owners) > 0 {
			w.startEditorDirectoryLocked(key, root, slot.owners)
		}
	}()
}
