package sessionindex

import "testing"

func TestResourceChangedFilter(t *testing.T) {
	for _, tc := range []struct {
		kind           string
		paths          []string
		overflow, want bool
	}{
		{"ai-session", nil, false, true},
		{"ai-session-tab", []string{"session.v1.jsonl"}, false, true},
		{"ai-session", []string{"other"}, true, true},
		{"ai-session", []string{"other", "foo\\SESSION.V1.JSONL"}, false, true},
		{"ai-session", []string{"a/Meta.json"}, false, true},
		{"ai-session", []string{"meta.json.old"}, false, false},
		{"memo", nil, true, false},
		{"bridge", []string{"meta.json"}, false, false},
	} {
		if got := affectsSessionIndex(tc.kind, tc.paths, tc.overflow); got != tc.want {
			t.Fatalf("filter(%+v)=%v", tc, got)
		}
	}
}
