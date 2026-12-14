package steward

import (
	"datalens/internal/aitransport"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCapabilityIntersectionAndClosedLegacyBridge(t *testing.T) {
	f := scripted(t)
	f.s.deps.legacyProtocol = false
	x := f.bind()
	if _, err := f.call("a", request{Op: "begin", ID: x.Binding.Key, Revision: x.Revision, Value: "old client"}); err == nil {
		t.Fatal("legacy route enabled")
	}
	defs := []aitransport.ToolDef{{Name: "browser_snapshot"}, {Name: "browser_click"}, {Name: "browser_evaluate"}, {Name: "read_file"}, {Name: "edit_file"}, {Name: "mcp__windows__example"}}
	for _, tc := range []struct {
		task task
		want int
	}{
		{task{}, 0},
		{task{Browser: true}, 1},
		{task{Browser: true, WebActions: true}, 2},
		{task{Browser: true, WebActions: true, Targets: []grant{{Scope: "read"}}}, 2},
		{task{Browser: true, WebActions: true, Targets: []grant{{Scope: "edit"}}}, 4},
	} {
		if got := projectTools(defs, tc.task); len(got) != tc.want {
			t.Fatalf("capability projection: %+v", got)
		}
	}
}

func TestCompactWholeGroupsAndRefreshState(t *testing.T) {
	job := &task{ID: "job", User: "original"}
	f := &flight{prompt: []aitransport.Message{{Role: "system", Content: "prefix"}, {Role: "user", Content: "original"}, {Role: "assistant", Content: "a", ToolCalls: []aitransport.ToolCall{{Id: "one", Name: "read_file"}}}, {Role: "tool", ToolCallId: "one", Content: strings.Repeat("data", 1000)}, {Role: "assistant", Content: "b", ToolCalls: []aitransport.ToolCall{{Id: "two", Name: "read_file"}}}, {Role: "tool", ToolCallId: "two", Content: "last"}}}
	n := ledger{Tasks: []task{{ID: "other", Parent: "unknown", User: "unrelated secret"}}}
	if err := n.refreshContext(job, f, 5); err != nil {
		t.Fatal(err)
	}
	compact(job, f)
	if err := n.refreshContext(job, f, 4); err != nil {
		t.Fatal(err)
	}
	if len(f.prompt) != 5 || f.prompt[1].Content != "original" || len(f.prompt[3].ToolCalls) != 1 || f.prompt[4].ToolCallId != "two" || job.Summary == "" || strings.Contains(f.prompt[0].Content, "unrelated") || strings.Count(f.prompt[0].Content, "本轮只读状态") != 1 {
		t.Fatal("unsafe summary boundary")
	}
}

func TestRevokeWithdrawsEntireManagedBatch(t *testing.T) {
	f := scripted(t)
	x := f.bind()
	for i := 0; i < 2; i++ {
		x = f.ok(request{Op: "grant", Scope: "read", Value: t.TempDir(), Revision: x.Revision})
	}
	root := f.dispatch("paired", x.Grants[0].ID, x.Grants[1].ID)
	x = f.until(func(r reply) bool { return len(r.Work) == 2 })
	if _, err := f.call("a", request{Op: "export-legacy", Revision: x.Revision}); err == nil {
		t.Fatal("live export")
	}
	x = f.ok(request{Op: "revoke", Revision: x.Revision, ID: x.Grants[0].ID})
	if len(x.Tasks) != 3 {
		t.Fatalf("incomplete batch %d", len(x.Tasks))
	}
	for _, job := range x.Tasks {
		if job.Root != root || job.live() {
			t.Fatal("orphan", job.ID)
		}
	}
	if len(f.snapshot().Work) > 0 {
		t.Fatal("orphaned work ticket")
	}
}

func TestReportRequiresMatchingUserDecision(t *testing.T) {
	f := scripted(t)
	f.config = strings.Replace(accounts, "{", `{"subAgentModelChoices":["p2|m"],`, 1)
	x := f.bind()
	if len(x.Candidates) != 1 || x.Candidates[0].Key == x.Binding.Key {
		t.Fatalf("bad candidates %+v", x.Candidates)
	}
	// Candidate metadata is included in bind and snapshot, not write receipts.
	for i := 0; i < 2; i++ {
		x = f.ok(request{Op: "grant", Scope: "read", Value: t.TempDir(), Revision: x.Revision})
	}
	x = f.snapshot()
	r := request{Op: "dispatch", ID: x.Binding.Key, Revision: x.Revision, Value: "reports", RequestID: "reports", AgentRoute: x.Candidates[0].Key, Targets: []string{x.Grants[0].ID, x.Grants[1].ID}, Tools: []aitransport.ToolDef{{Name: "read_file", Description: "sample", Parameters: json.RawMessage(`{"type":"object"}`)}}}
	if _, err := f.call("a", request{Op: "dispatch", ID: r.ID, Revision: r.Revision, Value: "reports", RequestID: "not-listed", AgentRoute: "missing"}); err == nil {
		t.Fatal("unlisted model")
	}
	id := f.ok(r).TaskID
	var last string
	for i := 0; i < 2; i++ {
		x = f.until(func(y reply) bool { return y.byID(id).Prompt != nil })
		q := x.byID(id).Prompt
		if q.ReportID == "" || q.ReportID == last || x.byID(q.ReportID).Route.Key != r.AgentRoute {
			t.Fatal("wrong report")
		}
		last = q.ReportID
		if _, err := f.call("a", request{Op: "answer", ID: id, TicketID: q.ID, Value: "other"}); err == nil {
			t.Fatal("invalid answer")
		}
		f.ok(request{Op: "answer", ID: id, TicketID: q.ID, Value: q.Options[i]})
	}
	x = f.until(func(y reply) bool { return !y.byID(id).live() })
	if x.byID(id).Status != "partial" {
		t.Fatal("denied report should mark partial")
	}
	msgs, err := contextFor(x.ledger, task{Route: *x.Binding, Targets: x.byID(id).Targets, User: "new turn"})
	if err != nil || len(msgs) != 2 {
		t.Fatal("report entered unrelated prompt")
	}
}

func TestLegacyCopyIsSeparateAndInactive(t *testing.T) {
	f := scripted(t)
	x := f.bind()
	x = f.ok(request{Op: "note", Revision: x.Revision, Value: "active"})
	x = f.ok(request{Op: "note", Revision: x.Revision, Value: "old"})
	x = f.ok(request{Op: "forget", Revision: x.Revision, ID: x.Notes[1].ID})
	x = f.ok(request{Op: "watch", Revision: x.Revision, Value: "do not replay", Scope: "reminder", At: f.now.Add(time.Hour).UnixMilli()})
	z := f.ok(request{Op: "export-legacy", Revision: x.Revision})
	if z.Version != 2 || z.Binding == nil || z.Watches[0].Stopped {
		t.Fatal("live data changed")
	}
	raw, err := os.ReadFile(filepath.Join(f.d.Root(), "steward", "state-v1.json.v1-safe-export"))
	var n ledger
	if err != nil || json.Unmarshal(raw, &n) != nil || n.Version != 1 || n.Binding != nil || !n.Watches[0].Stopped || len(n.Notes) != 1 || n.Notes[0].Text != "active" {
		t.Fatal("unsafe downgrade")
	}
}
