package search

import (
	"os"
	"path/filepath"
	"testing"
)

// 第二轮独立审查回归测试。
// 初始工作区包含三个按路径排序的匹配文件：a.go、b.go、c.go。
func r2seed(t *testing.T) (string, *Searcher) {
	t.Helper()
	dir := t.TempDir()
	searcher := &Searcher{}
	for _, name := range []string{"a", "b", "c"} {
		writeSearchFile(t, filepath.Join(dir, name+".go"), "hit")
	}
	return dir, searcher
}

func r2query(t *testing.T, searcher *Searcher, dir string, offset int) *SearchResult {
	t.Helper()
	result, err := searcher.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{
		Offset: offset,
		Limit:  1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result == nil {
		t.Fatal("unexpected nil search result")
	}
	return result
}

// R2-04：watcher 主动使摘要失效后，分页请求必须获知快照已变化。
func TestRoundTwoWatcher(t *testing.T) {
	dir, searcher := r2seed(t)
	first := r2query(t, searcher, dir, 0)
	if first.Total != 3 || len(first.Hits) != 1 {
		t.Fatalf("unexpected initial result: %+v", first)
	}
	if first.Hits[0].Name != "a.go" {
		t.Fatalf("initial file=%s, want a.go", first.Hits[0].Name)
	}
	if err := os.Remove(filepath.Join(dir, "a.go")); err != nil {
		t.Fatal(err)
	}
	InvalidateWorkspaceCache(searcher, dir)
	result := r2query(t, searcher, dir, 1)
	if result.Cancelled || result.Truncated {
		t.Fatalf("unexpected incomplete result: %+v", result)
	}
	if result.Total != 2 || len(result.Hits) != 1 {
		t.Fatalf("unexpected refreshed result: %+v", result)
	}
	if result.Hits[0].Name != "c.go" {
		t.Errorf("file=%s, want c.go", result.Hits[0].Name)
	}
	if result.CacheHit {
		t.Error("invalidated snapshot must not be reused")
	}
	if !result.SnapshotChanged {
		t.Errorf("new total=%d page=%s snapshotChanged=false", result.Total, result.Hits[0].Name)
	}
}

// R2-01：缓存校验通过后、生成页面期间收到失效通知，不能继续返回过期结果。
func TestRoundTwoDuringPage(t *testing.T) {
	dir, searcher := r2seed(t)
	first := r2query(t, searcher, dir, 0)
	if first.Total != 3 {
		t.Fatalf("unexpected initial total=%d", first.Total)
	}
	fired := false
	searcher.testHook = func(stage string) {
		if fired || stage != "page-start" {
			return
		}
		fired = true
		if err := os.Remove(filepath.Join(dir, "a.go")); err != nil {
			t.Fatal(err)
		}
		InvalidateWorkspaceCache(searcher, dir)
	}
	result := r2query(t, searcher, dir, 1)
	if !fired {
		t.Fatal("page-start test hook did not execute")
	}
	if result.Cancelled {
		t.Fatal("workspace invalidation must not be treated as cancellation")
	}
	if !result.Truncated && result.Total != 2 {
		t.Errorf("old total=%d cacheHit=%v snapshotChanged=%v", result.Total, result.CacheHit, result.SnapshotChanged)
	}
	if !result.Truncated {
		if len(result.Hits) != 1 || result.Hits[0].Name != "c.go" {
			t.Fatalf("expected refreshed page containing c.go, got %+v", result.Hits)
		}
		if result.CacheHit {
			t.Error("stale snapshot must not be reported as a cache hit")
		}
		if !result.SnapshotChanged {
			t.Error("refreshed result must report snapshot change")
		}
	}
	if result.Truncated && result.IncompleteReason == "" {
		t.Error("incomplete result must provide a reason")
	}
}

// R2-02：统计完成后文件变更，不能将旧 total 与更新后的正文混合返回。
func TestRoundTwoBeforePublish(t *testing.T) {
	dir, searcher := r2seed(t)
	fired := false
	searcher.testHook = func(stage string) {
		if fired || stage != "after-scan" {
			return
		}
		fired = true
		writeSearchFile(t, filepath.Join(dir, "a.go"), "hit hit hit")
	}
	result := r2query(t, searcher, dir, 0)
	if !fired {
		t.Fatal("after-scan test hook did not execute")
	}
	if result.Cancelled {
		t.Fatal("file mutation must not be treated as cancellation")
	}
	// a.go 有 3 条，b.go、c.go 各 1 条，总数应为 5。
	if !result.Truncated && result.Total != 5 {
		preview := ""
		if len(result.Hits) > 0 {
			preview = result.Hits[0].Preview
		}
		t.Errorf("total=%d expected 5 or explicit incomplete result, preview=%q", result.Total, preview)
	}
	if !result.Truncated && len(result.Hits) != 1 {
		t.Fatalf("expected one visible hit, got %+v", result.Hits)
	}
	if result.Truncated && result.IncompleteReason == "" {
		t.Error("incomplete result must provide a reason")
	}
	searcher.testHook = nil
	next := r2query(t, searcher, dir, 1)
	if next.Cancelled || next.Truncated {
		t.Fatalf("unexpected follow-up result: %+v", next)
	}
	if next.Total != 5 {
		t.Errorf("follow-up total=%d, want 5", next.Total)
	}
}

// R2-03：旧请求在发布前发现自身摘要失效，不能误删较新请求发布的有效缓存。
func TestRoundTwoOldInvalidatesNew(t *testing.T) {
	dir, searcher := r2seed(t)
	fired := false
	searcher.testHook = func(stage string) {
		if fired || stage != "before-publish" {
			return
		}
		fired = true
		// 旧扫描 A 完成后，工作区发生变化。
		writeSearchFile(t, filepath.Join(dir, "c.go"), "hit hit")
		// 新扫描 B 在 A 发布之前开始并完成。
		newer := r2query(t, searcher, dir, 0)
		if newer.Cancelled || newer.Truncated || newer.Total != 4 {
			t.Fatalf("unexpected newer result: %+v", newer)
		}
		if searcher.pageCacheStore().entryCount() != 1 {
			t.Fatal("newer search did not publish its valid cache")
		}
	}
	r2query(t, searcher, dir, 0)
	if !fired {
		t.Fatal("before-publish test hook did not execute")
	}
	if searcher.pageCacheStore().entryCount() != 1 {
		t.Error("old scan deleted newer entry")
	}
	searcher.testHook = nil
	page := r2query(t, searcher, dir, 1)
	if page.Cancelled || page.Truncated {
		t.Fatalf("unexpected cached page: %+v", page)
	}
	if page.Total != 4 {
		t.Errorf("cached total=%d, want 4", page.Total)
	}
	if !page.CacheHit {
		t.Error("valid newer cache should remain available")
	}
}
