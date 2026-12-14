package steward

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"datalens/internal/aitransport"
)

const accounts = `{"profiles":[{"id":"p1","name":"A","baseURL":"https://gateway.invalid/v1","apiKey":"private-fake-key","groupId":"g","models":[{"id":"wrong","model":"wrong"}]},{"id":"p2","baseURL":"https://other.invalid","groupId":"g"}],"profileGroups":[{"id":"g","currentMemberId":"p2","models":[{"id":"m","model":"bound","reasoningEffort":"high"}]}]}`

type fakeTransport struct {
	calls    int
	configs  []aitransport.Config
	messages [][]aitransport.Message
	needTool bool
}

func (f *fakeTransport) StreamResponse(_ context.Context, _ context.CancelCauseFunc, id string, cfg aitransport.Config, msgs []aitransport.Message, _ []aitransport.ToolDef, emit aitransport.Emitter, _ int) error {
	f.calls++
	f.configs = append(f.configs, cfg)
	f.messages = append(f.messages, msgs)
	if f.needTool {
		emit(aitransport.EventToolCall, aitransport.ToolCallPayload{Id: id, Name: "read_file", CallId: "call-1", ArgsDelta: `{"path":"`})
		emit(aitransport.EventToolCall, aitransport.ToolCallPayload{Id: id, ArgsDelta: `README.md"}`})
	} else {
		emit(aitransport.EventChunk, aitransport.ChunkPayload{Id: id, Delta: "verified mock"})
	}
	emit(aitransport.EventDone, aitransport.DonePayload{Id: id, FinishReason: "stop"})
	return nil
}

type ownerKey struct{}
type fixture struct {
	t      *testing.T
	s      *Service
	d      Deps
	model  *fakeTransport
	now    time.Time
	config string
}

func setup(t *testing.T) *fixture {
	root := t.TempDir()
	f := &fixture{t: t, now: time.Unix(1_800_000_000, 0), config: accounts, model: &fakeTransport{}}
	f.d = Deps{
		legacyProtocol: true,
		Root:           func() string { return root }, Config: func() (string, error) { return f.config, nil },
		Owner: func(ctx context.Context) string { return ctx.Value(ownerKey{}).(string) },
		Now:   func() time.Time { return f.now }, Transport: f.model}
	f.s = New(f.d)
	return f
}
func (f *fixture) call(w string, r request) (reply, error) {
	b, _ := json.Marshal(r)
	data, err := f.s.StewardCommand(context.WithValue(context.Background(), ownerKey{}, w), string(b))
	x := reply{ledger: &ledger{}}
	if err == nil {
		err = json.Unmarshal([]byte(data), &x)
	}
	return x, err
}
func (f *fixture) ok(r request) reply {
	f.t.Helper()
	x, err := f.call("a", r)
	if err != nil {
		f.t.Fatal(r.Op, err)
	}
	return x
}
func (f *fixture) snapshot() reply { return f.ok(request{Op: "snapshot"}) }
func (f *fixture) bind() reply {
	f.t.Helper()
	x := f.snapshot()
	if len(x.Models) != 2 || x.Models[0].Model != "bound" {
		f.t.Fatal("group resolution", x.Models)
	}
	return f.ok(request{Op: "bind", Revision: x.Revision, Value: x.Models[0].Key})
}
func (f *fixture) start(ids ...string) reply {
	x := f.snapshot()
	return f.ok(request{Op: "begin", Revision: x.Revision, Targets: ids, ID: x.Binding.Key, Value: "hello"})
}
func TestIdentityAndRouteSurviveWindows(t *testing.T) {
	f := setup(t)
	a := f.bind()
	b, err := f.call("b", request{Op: "snapshot"})
	if err != nil || a.Identity != b.Identity || a.Identity.Kind != "steward_global" || len(a.Grants) != 0 {
		t.Fatal(a, b, err)
	}
	if _, err = f.call("b", request{Op: "name", Value: "other", Revision: b.Revision - 1}); err == nil {
		t.Fatal("stale writer")
	}
	r := f.start()
	if _, err = f.call("b", request{Op: "round", ID: r.TaskID}); err == nil {
		t.Fatal("cross-window execution")
	}
	f.ok(request{Op: "round", ID: r.TaskID})
	if len(f.model.configs) != 1 || f.model.configs[0].AccountID != "p1" || f.model.configs[0].Model != "bound" || !f.model.configs[0].BoundRoute {
		t.Fatal("not pinned")
	}
	f.s = New(f.d)
	snapshot := f.snapshot()
	if snapshot.Identity != a.Identity || snapshot.Tasks[0].Answer != "verified mock" {
		t.Fatal("not durable")
	}
	data, _ := os.ReadFile(f.s.file)
	for _, s := range []string{"private-fake-key", "apiKey", "workspace", "cwd", "other.invalid"} {
		if strings.Contains(string(data), s) {
			t.Fatal("leaked", s)
		}
	}
	r = f.start()
	f.config = strings.Replace(accounts, "gateway.invalid", "changed.invalid", 1)
	if _, err = f.call("a", request{Op: "round", ID: r.TaskID}); err == nil || f.model.calls != 1 {
		t.Fatal("silent fallback")
	}
}
func TestTargetsAndInterruptedEffects(t *testing.T) {
	f := setup(t)
	x := f.bind()
	a, b := t.TempDir(), t.TempDir()
	x = f.ok(request{Op: "grant", Value: a, Revision: x.Revision, Scope: "read"})
	x = f.ok(request{Op: "grant", Value: b, Revision: x.Revision, Scope: "edit"})
	if _, err := f.call("a", request{Op: "grant", Value: f.d.Root(), Revision: x.Revision, Scope: "edit"}); err == nil {
		t.Fatal("app data grant")
	}
	f.model.needTool = true
	job := f.start(x.Grants[0].ID, x.Grants[1].ID)
	tools := []aitransport.ToolDef{{Name: "read_file", Description: "read", Parameters: json.RawMessage(`{"type":"object"}`)}}
	y := f.ok(request{Op: "round", ID: job.TaskID, Tools: tools})
	if len(y.Calls) != 1 || y.Calls[0].Arguments != `{"path":"README.md"}` {
		t.Fatal(y)
	}
	r := request{Op: "permit", ID: job.TaskID, ToolID: y.Calls[0].Id, Target: "C"}
	if _, e := f.call("a", r); e == nil {
		t.Fatal("unrelated target")
	}
	r.Target = x.Grants[0].ID
	f.ok(r)
	if _, e := f.call("a", r); e == nil {
		t.Fatal("replay")
	}
	f.s = New(f.d)
	if f.snapshot().Tasks[0].Status != "verify" || f.model.calls != 1 {
		t.Fatal("replayed unknown side effect")
	}
	_ = f.start(x.Grants[0].ID)
	f.ok(request{Op: "revoke", ID: x.Grants[0].ID, Revision: f.snapshot().Revision})
	if len(f.s.active) > 0 {
		t.Fatal("revoke did not stop flight")
	}
}
func TestDirectoryReplacementAndOffline(t *testing.T) {
	f := setup(t)
	x := f.bind()
	a := filepath.Join(t.TempDir(), "repo")
	if err := os.Mkdir(a, 0700); err != nil {
		t.Fatal(err)
	}
	x = f.ok(request{Op: "grant", Value: a, Revision: x.Revision, Scope: "read"})
	r := f.start(x.Grants[0].ID)
	if err := os.Rename(a, a+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(a, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := f.call("a", request{Op: "round", ID: r.TaskID}); err == nil || f.model.calls != 0 {
		t.Fatal("replaced root")
	}
	_ = f.start()
	f.now = f.now.Add(3 * time.Minute)
	if f.snapshot().Tasks[1].Status != "paused" {
		t.Fatal("orphaned execution")
	}
}
func TestModelHistoryDoesNotCrossTargetsOrAccounts(t *testing.T) {
	f := setup(t)
	f.bind()
	r := f.start()
	f.ok(request{Op: "round", ID: r.TaskID})
	r = f.start()
	f.ok(request{Op: "round", ID: r.TaskID})
	if len(f.model.messages[1]) != 4 {
		t.Fatal("same conversation lost")
	}
	x := f.snapshot()
	f.ok(request{Op: "bind", Revision: x.Revision, Value: x.Models[1].Key})
	r = f.start()
	f.ok(request{Op: "round", ID: r.TaskID})
	if len(f.model.messages[2]) != 2 {
		t.Fatal("old route carried into new account")
	}
}
func TestBrowserLeaseAndTakeover(t *testing.T) {
	f := setup(t)
	x := f.snapshot()
	f.ok(request{Op: "browser", Value: "persistent", Revision: x.Revision})
	if len(f.s.leases) != 0 {
		t.Fatal("prefetched")
	}
	var wg sync.WaitGroup
	wg.Add(2)
	wins := make(chan *lease, 2)
	for _, owner := range []string{"a", "b"} {
		go func() {
			defer wg.Done()
			if y, err := f.call(owner, request{Op: "open", Target: "browser"}); err == nil {
				wins <- y.Ticket
			}
		}()
	}
	wg.Wait()
	close(wins)
	if len(wins) != 1 {
		t.Fatal("duplicate opens", len(wins))
	}
	l := <-wins
	if ClaimProfile(f.s, context.WithValue(context.Background(), ownerKey{}, "other"), "tab", l.Profile) != "" {
		t.Fatal("wrong owner accepted")
	}
	if ClaimProfile(f.s, context.WithValue(context.Background(), ownerKey{}, l.Owner), "tab", l.Profile) == "" {
		t.Fatal("claim failed")
	}
	r := request{Op: "ready", Target: l.Target, ID: l.ID, Value: "tab"}
	if _, err := f.call(l.Owner, r); err != nil {
		t.Fatal(err)
	}
	r.Op = "take"
	if _, err := f.call(l.Owner, r); err != nil {
		t.Fatal(err)
	}
	r.Op = "touch"
	if _, err := f.call(l.Owner, r); err == nil {
		t.Fatal("user takeover ignored")
	}
	f.s = New(f.d)
	if len(f.snapshot().Browsers) > 0 {
		t.Fatal("restored tabs")
	}
	y := f.ok(request{Op: "open", Target: "browser"})
	if y.Ticket.Profile != l.Profile || y.Ticket.ID == l.ID {
		t.Fatal("profile/generation mismatch")
	}
}
