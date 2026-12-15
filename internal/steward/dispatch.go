package steward

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"datalens/internal/aitransport"
)

// A Dot task owns its model route and tree. The originating window can host
// a particular approved tool call, but it never drives the model loop.
type question struct {
	ID       string   `json:"id"`
	Text     string   `json:"text"`
	Options  []string `json:"options,omitempty"`
	ReportID string   `json:"reportId,omitempty"`
	Handoff  string   `json:"handoff,omitempty"`
}
type step struct {
	At   int64  `json:"at"`
	Kind string `json:"kind"`
	Ref  string `json:"ref"`
}
type workItem struct {
	ID     string               `json:"id"`
	Ticket string               `json:"ticket"`
	Call   aitransport.ToolCall `json:"call"`
	Tool   aitransport.ToolDef  `json:"tool"`
}

func (n *ledger) byID(id string) *task {
	for i := range n.Tasks {
		if n.Tasks[i].ID == id {
			return &n.Tasks[i]
		}
	}
	return nil
}
func rootCount(active map[string]*flight) int {
	count := 0
	for _, f := range active {
		if f.Parent == "" {
			count++
		}
	}
	return count
}
func (s *Service) candidates() []route {
	if s.deps.Config == nil {
		return nil
	}
	raw, err := s.deps.Config()
	if err != nil {
		return nil
	}
	var cfg struct{ SubAgentModelChoices []string }
	if json.Unmarshal([]byte(raw), &cfg) != nil {
		return nil
	}
	all, _ := routes(raw)
	var found []route
	for _, a := range all {
		if slices.Contains(cfg.SubAgentModelChoices, a.Account+"|"+a.ModelID) {
			found = append(found, a)
		}
	}
	return found
}
func (s *Service) choice(key string) (route, bool) {
	for _, a := range s.candidates() {
		if a.Key == key {
			return a, true
		}
	}
	return route{}, false
}
func (s *Service) validRoute(n *ledger, t task) bool {
	if n.Binding == nil {
		return false
	}
	if t.Parent == "" {
		return *n.Binding == t.Route
	}
	root := n.byID(t.Root)
	if root == nil || !root.live() || root.Route != *n.Binding {
		return false
	}
	if root.AgentRoute == nil {
		return t.Route == root.Route
	}
	a, ok := s.choice(root.AgentRoute.Key)
	return ok && a == *root.AgentRoute && a == t.Route
}
func (s *Service) work(owner string) []workItem {
	var items []workItem
	for _, t := range s.state.Tasks {
		f := s.active[t.ID]
		if f == nil || !f.managed || f.owner != owner || f.ticket == "" || len(f.pending) == 0 || t.Status != "waiting" {
			continue
		}
		call := f.pending[0]
		for _, d := range f.tools {
			if d.Name == call.Name {
				items = append(items, workItem{t.ID, f.ticket, call, d})
				break
			}
		}
	}
	return items
}
func (s *Service) dispatch(n *ledger, r request, owner string, out *reply) error {
	if r.RequestID == "" || len(r.RequestID) > 128 {
		return errors.New("缺少交办标识")
	}
	for _, t := range n.Tasks {
		if t.RequestID == r.RequestID {
			return errors.New("这次交办已接收，不重复发送")
		}
	}
	if len(r.Tools) > 0 && aitransport.ValidateTools(r.Tools) != nil {
		return errors.New("本次工具列表无效")
	}
	if err := s.begin(n, r, owner, out); err != nil {
		return err
	}
	f := s.active[out.TaskID]
	f.managed = true
	f.tools = projectTools(r.Tools, f.task)
	f.prompt[0].Content += " 你是调度者。执行类动作一律通过 spawn_agent 委派一个明确目标。可在同一轮并行派出多个独立任务，完成报告会自动送回。不得代批、变更账号、扩大范围。能自行判断的直接决定并告知；只有确实缺少关键信息或需要用户做不可逆选择时才用 ask_user，不要为确认范围反复追问。没有派发能力时只做普通对话。"
	if len(f.tools) > 0 {
		names := []string{}
		for _, d := range f.tools {
			names = append(names, d.Name)
		}
		f.prompt[0].Content += " 本次可申请的子任务能力：" + strings.Join(names, "，") + "。未选项目时是全局范围（target 为 global），也可以用 target 为 browser 派独立网页子任务。"
	}
	s.schedule(out.TaskID)
	return nil
}
func (s *Service) schedule(id string) {
	f := s.active[id]
	if f == nil || !f.managed || f.scheduled {
		return
	}
	f.scheduled = true
	go func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.active[id] != f {
			return
		}
		defer func() {
			f.scheduled = false
			if s.active[id] != f && f.Parent != "" {
				s.schedule(f.Parent)
			}
		}()
		s.drive(id, f)
	}()
}
func (s *Service) drive(id string, f *flight) {
	for s.active[id] == f {
		n := s.copy()
		t := n.byID(id)
		if t == nil || !t.live() || t.Prompt != nil || f.ticket != "" || t.Status == "executing" {
			return
		}
		if !s.validRoute(n, *t) {
			s.failTree(t.Root, "指定模型或授权发生变化，已暂停")
			return
		}
		_, cfg := s.models()
		model, ok := cfg[t.Route.Key]
		if !ok {
			s.failTree(t.Root, "指定账号或模型不可用，不会自动切换")
			return
		}
		for _, g := range t.Targets {
			if isGlobalGrant(g) {
				continue
			}
			if !slices.Contains(n.Grants, g) || g.check() != nil {
				s.failTree(t.Root, "项目离线或授权变化，请重新确认")
				return
			}
		}
		if len(f.pending) > 0 {
			stop, err := s.consume(n, t, f)
			if err != nil {
				s.failTree(t.Root, err.Error())
				return
			}
			if stop {
				return
			}
			continue
		}
		if len(f.children) > 0 && !s.join(n, t, f) {
			return
		}
		for _, msg := range f.queue {
			f.prompt = append(f.prompt, aitransport.Message{Role: "user", Content: msg})
		}
		f.queue = nil
		defs := controlTools(*t, len(f.tools) > 0)
		if t.Parent != "" {
			defs = append(defs, f.tools...)
		}
		if t.Blocked {
			defs = nil
		}
		if err := s.prepare(n, t, f, defs, &model); err != nil {
			s.failTree(t.Root, err.Error())
			return
		}
		err := s.round(context.Background(), n, t, f, model, defs, &reply{})
		if err != nil && s.active[id] == f {
			s.failTree(f.Root, "请求未能完成，已暂停："+err.Error())
			return
		}
	}
}
func (s *Service) join(n *ledger, t *task, f *flight) bool {
	for _, c := range f.children {
		if s.active[c] != nil {
			if t.Status != "joining" {
				t.Status = "joining"
				s.persist(n, t.Root)
			}
			return false
		}
	}
	for len(f.children) > 0 {
		c := f.children[0]
		f.children = f.children[1:]
		child := n.byID(c)
		if child == nil {
			continue
		}
		report := child.Answer
		if child.Status != "done" {
			report = child.Reason
			if report == "" {
				report = "未完整交付，请勿重试"
			}
			t.Blocked = true
		}
		if child.Route != t.Route && child.Status == "done" {
			q := question{ID: rand.Text(), ReportID: c, Text: "子任务使用了不同模型。将下方报告发给 " + t.Route.Label + "？", Options: []string{"发送报告", "只留在本机"}}
			t.Prompt = &q
			t.Status = "waiting"
			f.review = c
			s.persist(n, t.Root)
			return false
		}
		f.queue = append(f.queue, "子任务 "+c+"（"+child.Status+"，仅供参考）："+bounded(report, 3500))
	}
	return true
}
func (s *Service) persist(n *ledger, root string) bool {
	if err := s.commit(n); err != nil {
		for id, f := range s.active {
			if f.Root == root {
				s.drop(id)
			}
		}
		if s.deps.Warn != nil {
			s.deps.Warn("管家账本写入失败，已停止派发")
		}
		return false
	}
	return true
}
func (s *Service) failTree(root, reason string) bool {
	n := s.copy()
	for i := range n.Tasks {
		t := &n.Tasks[i]
		if t.Root == root && t.live() {
			t.interrupt(reason)
			s.drop(t.ID)
		}
	}
	return s.persist(n, root)
}
func (s *Service) control(r request, owner string) error {
	n := s.copy()
	t := n.byID(r.ID)
	f := s.active[r.ID]
	if f == nil || !f.managed || t == nil || !t.live() {
		return errors.New("任务已结束，不再接收旧请求")
	}
	text := strings.TrimSpace(r.Value)
	switch r.Op {
	case "stop-tree":
		if t.Parent == "" {
			if !s.failTree(t.Root, "已停止，已执行的操作不会自动撤销") {
				return errors.New("任务已停止，账本写入失败，请核实结果")
			}
			return nil
		}
		t.interrupt("子任务已停止")
		s.drop(t.ID)
	case "compact-tree":
		f.compact = true
		return nil
	case "queue-message":
		if text == "" || len(text) > 12000 || len(f.queue) >= 8 || t.Prompt != nil {
			return errors.New("请先处理待答，或缩短补充内容")
		}
		f.queue = append(f.queue, "用户补充："+text)
		t.Steps = append(slices.Clone(t.Steps), step{s.deps.Now().UnixMilli(), "补充", bounded(text, 120)})
	case "answer":
		if t.Prompt == nil || t.Prompt.ID != r.TicketID || text == "" || len(text) > 8000 {
			return errors.New("问题已处理、已撤回或回答无效")
		}
		if f.review != "" {
			child := n.byID(f.review)
			if child == nil || child.ID != t.Prompt.ReportID || child.Parent != t.ID || child.Status != "done" || !slices.Contains(t.Prompt.Options, text) {
				return errors.New("报告已失效")
			}
			report := "用户未授权跨模型传送报告，勿重试。"
			if text == t.Prompt.Options[0] {
				report = bounded(child.Answer, 3500)
			} else {
				t.Blocked = true
			}
			f.queue = append(f.queue, "子任务报告（仅供参考）："+report)
			f.review = ""
		} else {
			if len(f.pending) == 0 || f.pending[0].Name != "ask_user" {
				return errors.New("待答项已变化")
			}
			f.reply("用户答复（仅为本次问题的回答，不构成工具授权）：" + text)
		}
		t.Steps = append(slices.Clone(t.Steps), step{s.deps.Now().UnixMilli(), "已回答", bounded(t.Prompt.Text+"："+text, 300)})
		t.Prompt = nil
		t.Status = "queued"
	default:
		return errors.New("未知任务指令")
	}
	f.last = s.deps.Now()
	if !s.persist(n, t.Root) {
		return errors.New("任务状态未写入")
	}
	if r.Op == "stop-tree" {
		s.schedule(t.Parent)
	} else {
		s.schedule(t.ID)
	}
	return nil
}
func (f *flight) reply(body string) {
	c := f.pending[0]
	f.pending = f.pending[1:]
	f.prompt = append(f.prompt, aitransport.Message{Role: "tool", Name: c.Name, ToolCallId: c.Id, Content: body})
}
func bounded(v string, count int) string {
	r := []rune(v)
	if len(r) <= count {
		return v
	}
	return string(r[:count]) + "…"
}
