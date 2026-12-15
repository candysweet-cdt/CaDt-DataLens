package steward

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"datalens/internal/aitransport"
)

// Isolated model adapter shared by the browser fixture and the Go tests.
// No endpoint, credentials, real command or filesystem tool is used.
type dotScript struct{}

func (dotScript) StreamResponse(ctx context.Context, _ context.CancelCauseFunc, id string, cfg aitransport.Config, m []aitransport.Message, defs []aitransport.ToolDef, emit aitransport.Emitter, _ int) error {
	if !cfg.BoundRoute {
		panic("unbound route")
	}
	tool := func(name string, args any) {
		b, _ := json.Marshal(args)
		emit(aitransport.EventToolCall, aitransport.ToolCallPayload{Id: id, CallId: "c1", Name: name, ArgsDelta: string(b)})
	}
	initial := m[len(m)-1].Content
	for _, v := range m {
		if v.Role == "tool" {
			initial = "finished"
		}
	}
	switch initial {
	case "web session":
		tool("spawn_agent", map[string]string{"target": "browser", "preset": "browser", "task": "pass web"})
	case "pass web":
		tool("request_handoff", map[string]any{})
	case "周会上只有三分钟，怎么讲这次导入提速？":
		emit(aitransport.EventChunk, aitransport.ChunkPayload{Id: id, Delta: "先让大家看同一份文件打开两次。左边还在转圈时，右边已经能翻到第一百行了。\n\n再说具体快了多少，最后留半分钟讲还有哪些文件会慢。"})
	case "同一份样例，原来要 12 秒，现在 3 秒。":
		emit(aitransport.EventChunk, aitransport.ChunkPayload{Id: id, Delta: "标题就写 **同一份样例，少等 9 秒**。\n\n页脚标上样例大小和测试环境，别把这次结果说成所有文件都快了 4 倍。"})
	case "帮我把这段整理成演示稿。":
		emit(aitransport.EventChunk, aitransport.ChunkPayload{Id: id, Delta: "可以。三分钟够讲一个例子。"})
		tool("ask_user", map[string]any{"question": "这次主要讲给谁听？", "options": []string{"产品和设计同事", "开发同事"}})
	case "inspect", "paired", "reports":
		start := strings.Index(m[0].Content, "[{")
		end := strings.Index(m[0].Content, "}]")
		if start < 0 || end < start {
			panic("missing targets")
		}
		var grants []struct{ ID string }
		if json.Unmarshal([]byte(m[0].Content[start:end+2]), &grants) != nil {
			panic("invalid target")
		}
		if initial == "inspect" {
			tool("spawn_agent", map[string]string{"target": grants[0].ID, "task": "read example", "preset": "read"})
		} else {
			for i, g := range grants {
				goal := "read example"
				if initial == "reports" {
					goal = "produce report"
				}
				b, _ := json.Marshal(map[string]string{"target": g.ID, "task": goal, "preset": "read"})
				emit(aitransport.EventToolCall, aitransport.ToolCallPayload{Id: id, Index: i, CallId: g.ID, Name: "spawn_agent", ArgsDelta: string(b)})
			}
		}
	case "global spawn":
		tool("spawn_agent", map[string]string{"target": "global", "task": "read example", "preset": "read"})
	case "read example":
		tool("read_file", map[string]string{"path": "README.md"})
	case "alpha", "beta":
		tool("ask_user", map[string]any{"question": "选择 " + initial, "options": []string{"继续", "稍后"}})
	case "wait for cancellation":
		<-ctx.Done()
		return ctx.Err()
	default:
		emit(aitransport.EventChunk, aitransport.ChunkPayload{Id: id, Delta: "verified mock"})
	}
	var d aitransport.DonePayload
	_ = json.Unmarshal([]byte(`{"finishReason":"stop","statusCode":200,"usage":{"promptTokens":5,"completionTokens":2,"totalTokens":7}}`), &d)
	emit(aitransport.EventDone, d)
	return nil
}
func scripted(t *testing.T) *fixture {
	f := setup(t)
	f.d.Transport = dotScript{}
	f.s = New(f.d)
	return f
}
func (f *fixture) dispatch(text string, ids ...string) string {
	f.t.Helper()
	for i := 0; i < 8; i++ {
		x := f.snapshot()
		r := request{Op: "dispatch", Revision: x.Revision, ID: x.Binding.Key, RequestID: text, Value: text, Targets: ids}
		if len(ids) > 0 {
			r.Tools = []aitransport.ToolDef{{Name: "read_file", Description: "Mock", Parameters: json.RawMessage(`{"type":"object"}`)}}
		}
		out, err := f.call("a", r)
		if err == nil {
			return out.TaskID
		}
		if !strings.Contains(err.Error(), "其他窗口") {
			f.t.Fatal(err)
		}
	}
	f.t.Fatal("failed to dispatch")
	return ""
}
func (f *fixture) until(fn func(reply) bool) reply {
	f.t.Helper()
	expiry := time.Now().Add(4 * time.Second)
	for time.Now().Before(expiry) {
		x := f.snapshot()
		if fn(x) {
			return x
		}
		time.Sleep(3 * time.Millisecond)
	}
	f.t.Fatalf("timeout: %+v", f.snapshot().Tasks)
	return reply{}
}
func TestDotParallelRoutingAndLateAnswer(t *testing.T) {
	f := scripted(t)
	f.bind()
	a := f.dispatch("alpha")
	b := f.dispatch("beta")
	x := f.until(func(x reply) bool { return x.byID(a).Prompt != nil && x.byID(b).Prompt != nil })
	ask := x.byID(a).Prompt.ID
	if _, err := f.call("b", request{Op: "answer", ID: b, TicketID: ask, Value: "继续"}); err == nil {
		t.Fatal("foreign ask")
	}
	c := f.dispatch("unrelated")
	f.until(func(x reply) bool { return x.byID(c).Status == "done" })
	f.ok(request{Op: "stop-tree", ID: b})
	if _, err := f.call("b", request{Op: "answer", ID: b, TicketID: x.byID(b).Prompt.ID, Value: "继续"}); err == nil {
		t.Fatal("late answer")
	}
	r := request{Op: "answer", ID: a, TicketID: ask, Value: "继续"}
	if _, err := f.call("b", r); err != nil {
		t.Fatal(err)
	}
	if _, err := f.call("a", r); err == nil {
		t.Fatal("duplicate answer")
	}
	end := f.until(func(x reply) bool { return x.byID(a).Status == "done" })
	if end.byID(b).Prompt != nil || end.byID(a).Tokens != 14 || len(end.Attempts) != 4 {
		t.Fatalf("%+v", end.ledger)
	}
}
func TestDotChildBoundAndStop(t *testing.T) {
	for _, stop := range []bool{true, false} {
		f := scripted(t)
		x := f.bind()
		x = f.ok(request{Op: "grant", Revision: x.Revision, Scope: "read", Value: t.TempDir()})
		g := x.Grants[0].ID
		root := f.dispatch("inspect", g)
		x = f.until(func(x reply) bool { return len(x.Work) == 1 })
		w := x.Work[0]
		y, err := f.call("b", request{Op: "snapshot"})
		if err != nil || len(y.Work) != 0 {
			t.Fatal("owner isolation")
		}
		r := request{Op: "permit", ID: w.ID, ToolID: w.Call.Id, Target: g, TicketID: w.Ticket}
		if _, err = f.call("b", r); err == nil {
			t.Fatal("wrong window")
		}
		f.ok(r)
		if _, err = f.call("a", r); err == nil {
			t.Fatal("replayed permit")
		}
		r.Op = "result"
		r.Scope = "returned"
		r.Value = "synthetic result"
		if stop {
			f.ok(request{Op: "stop-tree", ID: root})
			if _, err = f.call("a", r); err == nil {
				t.Fatal("late result")
			}
			f.s = New(f.d)
			z := f.snapshot()
			if z.byID(w.ID).Status != "verify" || z.byID(root).live() || len(z.Work) != 0 {
				t.Fatal("resumed after stop")
			}
		} else {
			f.ok(r)
			end := f.until(func(x reply) bool { return x.byID(root).Status == "done" })
			if len(end.Attempts) != 4 || end.byID(w.ID).Tokens != 14 || end.byID(root).Tokens != 14 {
				t.Fatal("attempt mismatch")
			}
		}
	}
}
func TestDotBudgetAndMigration(t *testing.T) {
	f := scripted(t)
	x := f.bind()
	limits := x.Limits
	limits.Rounds = 1
	f.ok(request{Op: "limits", Limits: limits, Revision: x.Revision})
	id := f.dispatch("alpha")
	x = f.until(func(x reply) bool { return x.byID(id).Prompt != nil })
	f.ok(request{Op: "answer", ID: id, TicketID: x.byID(id).Prompt.ID, Value: "继续"})
	x = f.until(func(x reply) bool { return !x.byID(id).live() })
	if len(x.Attempts) != 1 || x.byID(id).Status != "paused" {
		t.Fatal("request above cap")
	}
	f.s = New(f.d)
	y := f.snapshot()
	if y.Binding.Key != x.Binding.Key || len(y.Attempts) != 1 || y.byID(id).live() {
		t.Fatal("restart replay")
	}
	raw, _ := json.Marshal(&ledger{Version: 1, Identity: x.Identity, Binding: x.Binding, Notes: []note{{ID: "keep", Text: "keep me"}}})
	file := filepath.Join(f.d.Root(), "steward", "state-v1.json")
	if err := os.WriteFile(file, raw, 0600); err != nil {
		t.Fatal(err)
	}
	f.s = New(f.d)
	migrated := f.snapshot()
	backup, err := os.ReadFile(file + ".pre-dot")
	if err != nil || string(backup) != string(raw) || migrated.Notes[0].Text != "keep me" || migrated.Identity != x.Identity || migrated.Version != 2 {
		t.Fatal("migration")
	}
}
func TestDotMemoryAndReminders(t *testing.T) {
	f := scripted(t)
	x := f.snapshot()
	x = f.ok(request{Op: "note", Scope: "event", Value: "check local report", At: f.now.Add(time.Minute).UnixMilli(), Revision: x.Revision})
	id := x.Notes[0].ID
	f.now = f.now.Add(time.Hour)
	for i := 0; i < 2; i++ {
		if e := f.s.sweep(); e != nil {
			t.Fatal(e)
		}
	}
	x = f.snapshot()
	if len(x.Notices) != 1 || x.Notes[0].Archived || len(x.Attempts) > 0 {
		t.Fatal("duplicate or charged reminder")
	}
	x = f.ok(request{Op: "forget", ID: id, Revision: x.Revision})
	if _, err := contextFor(x.ledger, task{Memory: []string{id}}); err == nil {
		t.Fatal("forgotten memory reused")
	}
	x = f.ok(request{Op: "purge", ID: id, Revision: x.Revision})
	if len(x.Notes) != 0 || len(x.Notices) != 0 {
		t.Fatal("retained memory")
	}
}
