package steward

import (
	"encoding/json"
	"strings"
	"testing"

	"datalens/internal/aitransport"
)

func TestGlobalPathDenylist(t *testing.T) {
	denied := []string{
		`C:\Windows\System32\cmd.exe`, `c:/windows`, `C:\Program Files\App`, `C:/ProgramData/x`,
		`C:\System Volume Information\x`, `D:\$Recycle.Bin`, `/etc/passwd`, `/usr/bin/env`, `/boot/vmlinuz`,
	}
	for _, p := range denied {
		if !dangerousGlobalPath(p) {
			t.Fatalf("should deny %s", p)
		}
	}
	allowed := []string{
		`D:\Games\PhantomBladeZero`, `C:\Users\admin\Documents\a.txt`, `/home/u/notes.txt`,
		`C:\WindowsOld\readme.txt`, `D:\Games\Program Files\not-top`,
	}
	for _, p := range allowed {
		if dangerousGlobalPath(p) {
			t.Fatalf("should allow %s", p)
		}
	}
	if !coversDangerousGlobalPath(`C:/`) || !coversDangerousGlobalPath(`C:`) || !coversDangerousGlobalPath(`/`) {
		t.Fatal("root should cover dangerous dirs")
	}
	if coversDangerousGlobalPath(`C:/Users`) {
		t.Fatal("sub dir should not cover")
	}
}

func TestCheckedGlobalPolicyRejectsDangerousTargets(t *testing.T) {
	g := globalGrant()
	call := func(name string, args any) aitransport.ToolCall {
		b, _ := json.Marshal(args)
		return aitransport.ToolCall{Name: name, Arguments: string(b)}
	}
	if _, err := checkedPolicy(g, call("read_file", map[string]any{"path": t.TempDir() + "/a.txt"})); err != nil {
		t.Fatal("allowed path rejected", err)
	}
	if _, err := checkedPolicy(g, call("list_dir", map[string]any{"path": `C:/`})); err != nil {
		t.Fatal("single-level drive listing should be allowed", err)
	}
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"read_file", map[string]any{"path": `C:\Windows\System32\cmd.exe`}},
		{"write_file", map[string]any{"path": `C:/Program Files/x/a.txt`}},
		{"glob", map[string]any{"pattern": "*", "path": `C:/`}},
		{"search_text", map[string]any{"query": "x", "path": `C:/`}},
		{"list_dir", map[string]any{"path": `C:/`, "depth": 2}},
		{"run_command", map[string]any{"command": `Get-ChildItem C:\Windows`}},
		{"app_control", map[string]any{"action": "get_editor", "params": map[string]any{"target": `C:/Windows/win.ini`}}},
	} {
		if _, err := checkedPolicy(g, call(tc.name, tc.args)); err == nil || !strings.Contains(err.Error(), "不允许") {
			t.Fatalf("%s should be rejected: %v", tc.name, err)
		}
	}
}

func TestGlobalDefaultTargetAllowsDelegation(t *testing.T) {
	f := scripted(t)
	x := f.bind()
	r := request{Op: "dispatch", Revision: x.Revision, ID: x.Binding.Key, RequestID: "global-spawn",
		Value: "global spawn", Tools: []aitransport.ToolDef{{Name: "read_file", Description: "Mock", Parameters: json.RawMessage(`{"type":"object"}`)}}}
	id := f.ok(r).TaskID
	x = f.until(func(y reply) bool { return len(y.Tasks) >= 2 })
	root := x.byID(id)
	if len(root.Targets) != 1 || !isGlobalGrant(root.Targets[0]) || root.Targets[0].Scope != "edit" {
		t.Fatalf("global target not default: %+v", root.Targets)
	}
	var child task
	for _, job := range x.Tasks {
		if job.Parent == id {
			child = job
		}
	}
	if child.ID == "" || len(child.Targets) != 1 || child.Targets[0].ID != globalTargetID {
		t.Fatalf("child target not global: %+v", child)
	}
	x = f.until(func(y reply) bool { return len(y.Work) == 1 })
	w := x.Work[0]
	if w.ID != child.ID || w.Call.Name != "read_file" {
		t.Fatalf("unexpected work: %+v", w)
	}
	f.ok(request{Op: "permit", ID: w.ID, ToolID: w.Call.Id, Target: globalTargetID, TicketID: w.Ticket})
	f.ok(request{Op: "result", ID: w.ID, ToolID: w.Call.Id, Target: globalTargetID, TicketID: w.Ticket, Scope: "returned", Value: "ok"})
	end := f.until(func(y reply) bool { return !y.byID(root.ID).live() })
	if end.byID(root.ID).Status != "done" {
		t.Fatalf("global task did not finish: %s %s", end.byID(root.ID).Status, end.byID(root.ID).Reason)
	}
}

func TestHistoryKeepsQuestionAndToolTurns(t *testing.T) {
	f := scripted(t)
	x := f.bind()
	g := globalGrant()
	base := task{At: f.now.UnixMilli(), Route: *x.Binding, Targets: []grant{g}, Status: "done", Evidence: []receipt{}, Memory: []string{}}
	legacy := base
	legacy.ID, legacy.User, legacy.Answer, legacy.Targets = "t0", "你好", "你好呀", nil
	first := base
	first.ID, first.User, first.Answer = "t1", "找游戏目录", "请告诉我盘符"
	first.Steps = []step{{At: 1, Kind: "已回答", Ref: "你想搜哪个盘？：D 盘"}}
	first.Evidence = []receipt{{Name: "glob", Target: globalTargetID, State: "returned", At: 1}}
	second := base
	second.ID, second.User, second.Answer = "t2", "D 盘吧", "正在窄化到 D 盘"
	third := task{Route: *x.Binding, Targets: []grant{g}, Browser: false, User: "影之刃零在哪个文件夹", Memory: []string{}}
	st := &ledger{Identity: x.Identity, Binding: x.Binding, Tasks: []task{legacy, first, second}}
	msgs, err := contextFor(st, third)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 8 {
		t.Fatalf("expected system + 3 turns + new user, got %d", len(msgs))
	}
	parts := []string{}
	for _, m := range msgs[1:] {
		parts = append(parts, m.Content)
	}
	joined := strings.Join(parts, "|")
	for _, want := range []string{"你好呀", "请告诉我盘符", "你想搜哪个盘？：D 盘", "D 盘吧", "正在窄化到 D 盘", "找游戏目录", "影之刃零在哪个文件夹"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("history missing %q: %s", want, joined)
		}
	}
	if !strings.Contains(msgs[0].Content, "全局") || !strings.Contains(msgs[0].Content, "Windows") {
		t.Fatalf("global instruction missing: %s", msgs[0].Content)
	}
	// 换了账号后历史不再带入。
	st.Binding = nil
	other := third
	other.Route = route{Key: "other", Account: "p2", ModelID: "m2", Model: "m2", Provider: "openai", Host: "other.invalid", Label: "Other"}
	msgs, err = contextFor(st, other)
	if err != nil || len(msgs) != 2 {
		t.Fatalf("history crossed account: %v %d", err, len(msgs))
	}
}
