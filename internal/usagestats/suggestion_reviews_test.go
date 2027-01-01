// 用隔离临时库验证评价的覆盖、时间窗、撤回和白名单。
package usagestats

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestSuggestionReviewLifecycle(t *testing.T) {
	root, previous := t.TempDir(), dataRoot
	Close()
	dataRoot = func() string { return root }
	t.Cleanup(func() { Close(); dataRoot = previous })
	now := time.Date(2026, 12, 30, 20, 21, 0, 0, time.Local)
	start := snapshotWindow("24h", now).startMs
	r := suggestionReview{ID: "ai-predict-one", Ts: start, ShownAt: start + 100, RatedAt: now.UnixMilli(), Reason: "close", Text: "补上测试", Model: "m", Target: "source", Surface: "panel", Outcome: "shown"}
	record := func(kind string, r suggestionReview) error {
		raw, err := json.Marshal(map[string]any{"suggestionEvent": kind, "review": r, "sessionId": "private-session"})
		if err != nil {
			t.Fatal(err)
		}
		return Record(string(raw))
	}
	check := func(key string, n int) {
		t.Helper()
		snap, err := loadSnapshotDailyAt(key, now)
		if err != nil || len(snap.Reviews) != n || len(snap.Suggestions) != 0 {
			t.Fatalf("%s: %+v, %v", key, snap.Reviews, err)
		}
		if n > 0 && snap.Reviews[0] != r {
			t.Fatalf("latest: %+v, want %+v", snap.Reviews[0], r)
		}
		raw, _ := json.Marshal(snap.Reviews)
		if strings.Contains(string(raw), "private-session") {
			t.Fatal("session persisted")
		}
	}
	for _, mutate := range []func(*suggestionReview){
		func(v *suggestionReview) { v.ID = "" }, func(v *suggestionReview) { v.Text = strings.Repeat("字", 81) },
		func(v *suggestionReview) { v.Reason = "unknown" }, func(v *suggestionReview) { v.Outcome = "bad" },
	} {
		bad := r
		mutate(&bad)
		if record("review", bad) == nil {
			t.Fatal("invalid review accepted")
		}
	}
	if err := record("review", r); err != nil {
		t.Fatal(err)
	}
	check("24h", 1)
	r.Reason = "exact"
	r.Outcome = "direct"
	r.SentChars = 4
	r.SharedChars = 4
	if err := record("review", r); err != nil {
		t.Fatal(err)
	}
	old := r
	old.Ts--
	old.ID = "ai-predict-old"
	if err := record("review", old); err != nil {
		t.Fatal(err)
	}
	Close()
	check("24h", 1)
	check("7d", 2)
	check("30d", 2)
	if err := record("unreview", suggestionReview{ID: r.ID}); err != nil {
		t.Fatal(err)
	}
	check("24h", 0)
}
