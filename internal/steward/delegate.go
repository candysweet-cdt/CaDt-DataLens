package steward

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"datalens/internal/aitransport"
)

// Deliberately not the ordinary host.default preset. A child is scoped to a
// single selected target. No hidden browser, session mutation or second hop.
func projectTools(input []aitransport.ToolDef, t task) []aitransport.ToolDef {
	out := []aitransport.ToolDef{}
	edit := slices.ContainsFunc(t.Targets, func(g grant) bool { return g.Scope == "edit" })
	for _, d := range input {
		allowed := false
		switch d.Name {
		case "read_file", "read_image", "read_video", "glob", "list_dir", "search_text", "code_outline", "web_search", "web_fetch":
			allowed = len(t.Targets) > 0
		case "write_file", "edit_file", "delete_path", "run_command", "background_command", "check_command", "stop_command", "terminal", "app_control":
			allowed = edit
		case "browser_navigate", "browser_back", "browser_forward", "browser_reload", "browser_snapshot", "browser_screenshot", "browser_wait", "browser_scroll", "browser_close":
			allowed = t.Browser
		case "browser_click", "browser_type", "browser_press_key", "browser_hover", "browser_select", "browser_resize":
			allowed = t.Browser && t.WebActions && (edit || len(t.Targets) == 0)
		default:
			// Desktop requires a persistent, explicitly armed desktop session.
			// A workspace grant is not authority to enter that separate mode.
			allowed = edit && !strings.HasPrefix(d.Name, "mcp__windows__") && (strings.HasPrefix(d.Name, "mcp__") || strings.HasPrefix(d.Name, "plugin__"))
		}
		if allowed {
			out = append(out, d)
		}
	}
	return out
}
func controlTools(t task, delegation bool) []aitransport.ToolDef {
	defs := []aitransport.ToolDef{{Name: "ask_user", Description: "Ask the user one short decision with optional choices. Only for missing information that blocks progress; decide and tell the user for everything else. Never an approval.", Parameters: json.RawMessage(`{"type":"object","properties":{"question":{"type":"string"},"options":{"type":"array","items":{"type":"string"}}},"required":["question"]}`)}}
	if t.Parent == "" && delegation {
		defs = append(defs, aitransport.ToolDef{Name: "spawn_agent", Description: "Delegate one bounded assignment to one selected target ID. Default global scope uses target global; a browser-only assignment uses target browser. A single call can contain several independent spawns. Reports arrive automatically. The exact model is locked by the user. Use read unless editing was explicitly requested. No further delegation.", Parameters: json.RawMessage(`{"type":"object","properties":{"target":{"type":"string"},"task":{"type":"string"},"preset":{"type":"string","enum":["read","edit","browser"]}},"required":["target","task","preset"]}`)})
		defs = append(defs, coordinationTools()...)
	}
	if t.Browser && t.Parent != "" {
		defs = append(defs, aitransport.ToolDef{Name: "request_handoff", Description: "Pause this task for manual control of the dedicated browser. Never ask for credentials. Resumes only after explicit return.", Parameters: json.RawMessage(`{"type":"object","properties":{}}`)})
	}
	return defs
}
func (s *Service) consume(n *ledger, t *task, f *flight) (bool, error) {
	call := f.pending[0]
	switch call.Name {
	case "request_handoff":
		if !t.Browser || t.Parent == "" {
			return true, errors.New("本任务未启用专属网页")
		}
		target := "browser"
		if len(t.Targets) > 0 {
			target = t.Targets[0].ID
		}
		t.Prompt = &question{ID: rand.Text(), Handoff: target, Text: "这一步需要你接管专属网页"}
		t.Status = "waiting"
		s.persist(n, t.Root)
		return true, nil
	case "ask_user":
		var args struct {
			Question string
			Options  []string
		}
		if json.Unmarshal([]byte(call.Arguments), &args) != nil || strings.TrimSpace(args.Question) == "" || len(args.Options) > 6 {
			return true, errors.New("无效追问，未自动作答")
		}
		for _, o := range args.Options {
			if len(o) > 500 || strings.TrimSpace(o) == "" {
				return true, errors.New("追问选项无效")
			}
		}
		t.Prompt = &question{ID: rand.Text(), Text: bounded(args.Question, 900), Options: args.Options}
		t.Status = "waiting"
		s.persist(n, t.Root)
		return true, nil
	case "agent_tree", "agent_send", "agent_compact", "agent_stop", "wait":
		return false, s.coordinate(n, t, f, call)
	case "spawn_agent":
		if t.Parent != "" {
			return true, errors.New("子任务不能再派发")
		}
		return false, s.spawn(n, t, f, call.Arguments)
	default:
		if t.Parent == "" || !slices.ContainsFunc(f.tools, func(d aitransport.ToolDef) bool { return d.Name == call.Name }) {
			return true, errors.New("工具未获授权")
		}
		f.ticket = rand.Text()
		t.Status = "waiting"
		s.persist(n, t.Root)
		return true, nil
	}
}
func (s *Service) spawn(n *ledger, t *task, f *flight, raw string) error {
	var a struct{ Target, Task, Preset string }
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if !json.Valid([]byte(raw)) || decoder.Decode(&a) != nil || strings.TrimSpace(a.Task) == "" || len(a.Task) > 8000 {
		return errors.New("子任务说明无效")
	}
	denied := func(reason string) error {
		f.reply("未派发：" + reason + "。请告知用户，不要重试。")
		t.Blocked = true
		return s.commit(n)
	}
	count := 0
	for _, job := range n.Tasks {
		if job.Root != t.ID || job.Parent == "" {
			continue
		}
		count++
		if isGlobalID(a.Target) {
			continue
		}
		if job.live() && job.has(a.Target) && (a.Preset == "edit" || job.Targets[0].Scope == "edit") {
			return denied("同一项目有编辑任务在途")
		}
	}
	if count >= n.Limits.Children {
		return denied("已达子任务数上限")
	}
	child := task{ID: "sub-" + rand.Text(), Root: t.ID, Parent: t.ID, Host: t.Host, Route: t.Route, User: a.Task, Status: "queued", At: s.deps.Now().UnixMilli(), Evidence: []receipt{}, Targets: []grant{}}
	if t.AgentRoute != nil {
		child.Route = *t.AgentRoute
	}
	browserOnly := false
	if a.Preset == "browser" {
		if !t.Browser {
			return denied("本次未申请专属网页")
		}
		child.Browser = true
		child.WebActions = t.WebActions
		browserOnly = a.Target == "browser"
	} else if a.Preset != "read" && a.Preset != "edit" {
		return denied("未选定该能力")
	}
	if !browserOnly {
		if len(t.Targets) == 0 {
			return denied("未选择目标")
		}
		i := slices.IndexFunc(t.Targets, func(g grant) bool { return g.ID == a.Target })
		if i < 0 {
			return denied("目标不在本次范围")
		}
		g := t.Targets[i]
		if a.Preset == "edit" && g.Scope != "edit" {
			return denied("目标为只读")
		}
		child.Targets = []grant{g}
	}
	tools := projectTools(f.tools, child)
	tools = slices.DeleteFunc(tools, func(d aitransport.ToolDef) bool {
		if child.Browser {
			return !strings.HasPrefix(d.Name, "browser_")
		}
		if a.Preset == "read" {
			switch d.Name {
			case "read_file", "read_image", "read_video", "glob", "list_dir", "search_text", "code_outline", "web_search", "web_fetch":
				return false
			}
			return true
		}
		return false
	})
	if len(tools) == 0 {
		return denied("当前宿主没有匹配的工具")
	}
	msgs, err := contextFor(n, child)
	if err != nil {
		return err
	}
	msgs[0].Content += " 你是本次任务的执行子会话。只处理这一个目标，不再派发。每次动作均由宿主确认。用户拒绝、未授权结果不得重试；最后报告结论、证据和未决项。"
	t.Steps = append(slices.Clone(t.Steps), step{child.At, "派发", child.ID})
	n.Tasks = append(n.Tasks, child)
	if err := s.commit(n); err != nil {
		return err
	}
	s.active[child.ID] = &flight{task: child, managed: true, owner: f.owner, last: s.deps.Now(), prompt: msgs, tools: tools}
	f.children = append(f.children, child.ID)
	f.reply("已派发 " + child.ID + "，报告会自动送回。")
	s.schedule(child.ID)
	return nil
}
