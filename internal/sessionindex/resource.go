package sessionindex

import "strings"

// ResourceChanged 作为资源监听回调只筛选事件，SQLite 标脏不能阻塞监听线程。
func (x *Index) ResourceChanged(kind, key string, paths []string, overflow bool) {
	if affectsSessionIndex(kind, paths, overflow) {
		go x.MarkDirty(key)
	}
}

func affectsSessionIndex(kind string, paths []string, overflow bool) bool {
	if kind != "ai-session" && kind != "ai-session-tab" {
		return false
	}
	if overflow || len(paths) == 0 {
		return true
	}
	for _, path := range paths {
		norm := strings.ToLower(strings.ReplaceAll(path, "\\", "/"))
		if strings.HasSuffix(norm, "session.v1.jsonl") || strings.HasSuffix(norm, "meta.json") {

			return true
		}
	}
	return false
}
