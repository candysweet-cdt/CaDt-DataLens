package steward

import (
	"context"
	"crypto/rand"
	"errors"
	"slices"
	"strings"
	"time"

	"datalens/internal/aitransport"
)

const (
	dailyRounds = 48
	maxRounds   = 8
)

type receipt struct {
	Digest string `json:"digest"`
	Name   string `json:"name"`
	Target string `json:"target"`
	State  string `json:"state"`
	At     int64  `json:"at"`
}
type task struct {
	Root       string    `json:"root,omitempty"`
	Parent     string    `json:"parent,omitempty"`
	RequestID  string    `json:"requestId,omitempty"`
	AgentRoute *route    `json:"agentRoute,omitempty"`
	Host       string    `json:"host,omitempty"`
	Prompt     *question `json:"prompt,omitempty"`
	Summary    string    `json:"summary,omitempty"`
	Steps      []step    `json:"steps,omitempty"`
	Blocked    bool      `json:"blocked,omitempty"`
	ID         string    `json:"id"`
	At         int64     `json:"at"`
	Route      route     `json:"route"`
	Targets    []grant   `json:"targets"`
	Browser    bool      `json:"browser"`
	WebActions bool      `json:"webActions,omitempty"`
	User       string    `json:"user"`
	Answer     string    `json:"answer"`
	Status     string    `json:"status"`
	Reason     string    `json:"reason,omitempty"`
	Rounds     int       `json:"rounds"`
	Tokens     int       `json:"tokens"`
	Evidence   []receipt `json:"evidence"`
	Memory     []string  `json:"memory"`
}

func (t task) has(id string) bool {
	for _, g := range t.Targets {
		if g.ID == id {
			return true
		}
	}
	return false
}
func (t task) live() bool {
	switch t.Status {
	case "queued", "thinking", "waiting", "executing", "joining":
		return true
	}
	return false
}
func (t *task) interrupt(reason string) {
	t.Prompt = nil
	t.Reason = reason
	t.Status = "paused"
	if len(t.Evidence) > 0 {
		i := len(t.Evidence) - 1
		if t.Evidence[i].State == "executing" {
			t.Evidence = slices.Clone(t.Evidence)
			t.Evidence[i].State = "verify"
			t.Status = "verify"
		} else {
			t.Status = "partial"
		}
	}
}

type flight struct {
	managed   bool
	system    string
	tools     []aitransport.ToolDef
	ticket    string
	queue     []string
	scheduled bool
	children  []string
	compact   bool
	review    string
	task
	owner   string
	last    time.Time
	cancel  context.CancelCauseFunc
	prompt  []aitransport.Message
	pending []aitransport.ToolCall
}

func (s *Service) drop(id string) {
	if f := s.active[id]; f != nil {
		if f.cancel != nil {
			f.cancel(context.Canceled)
		}
		delete(s.active, id)
	}
}
func (s *Service) begin(n *ledger, r request, owner string, out *reply) error {
	if n.Binding == nil || n.Binding.Key != r.ID {
		return errors.New("请先明确选择管家账号和模型")
	}
	_, cfg := s.models()
	if _, ok := cfg[r.ID]; !ok {
		return errors.New("指定账号或模型不可用，不会自动切换")
	}
	v := strings.TrimSpace(r.Value)
	if v == "" || len(v) > 32000 {
		return errors.New("消息为空或超过 32 KB")
	}
	if rootCount(s.active) >= n.Limits.Parallel {
		return errors.New("已达到并行任务上限，请稍后重试")
	}
	if r.UseBrowser && n.Browser == "" {
		return errors.New("请先绑定专属浏览器")
	}
	ids := slices.Clone(r.Targets)
	slices.Sort(ids)
	// 未勾选项目时默认使用全局范围：不要求先登记工作区；系统/受保护目录由
	// checkedGlobalPolicy 与前端路径解析共同拦截。
	var gs []grant
	var err error
	if len(ids) == 0 {
		gs = []grant{globalGrant()}
	} else {
		gs, err = n.targets(ids)
		if err != nil {
			return err
		}
	}
	if len(gs) > 16 {
		return errors.New("单次最多选择 16 个项目")
	}
	for _, f := range s.active {
		if f.owner == owner && r.Op != "dispatch" && !f.managed {
			return errors.New("此窗口已有任务执行中")
		}
		for _, g := range gs {
			// 全局范围是整套默认目标，不按单一项目串行；每次工具调用仍有逐项确认。
			if isGlobalGrant(g) {
				continue
			}
			if f.has(g.ID) && g.Scope != "read" {
				return errors.New("目标有编辑任务在途，请先核实其结果")
			}
		}
	}
	t := task{ID: rand.Text(), At: s.deps.Now().UnixMilli(), Route: *n.Binding, Targets: gs, User: v,
		Status: "queued", Browser: r.UseBrowser, WebActions: r.UseBrowser && r.WebActions, Evidence: []receipt{}, Memory: slices.Clone(r.Memory)}
	if r.Op == "dispatch" {
		t.Host = owner
		t.Root = t.ID
		t.RequestID = r.RequestID
		if r.AgentRoute != "" {
			a, ok := s.choice(r.AgentRoute)
			if !ok {
				return errors.New("点名模型不可用或不在允许清单")
			}
			t.AgentRoute = &a
		}
	}
	msgs, err := contextFor(n, t)
	if err != nil {
		return err
	}
	n.Tasks = append(n.Tasks, t)
	if err = s.commit(n); err != nil {
		return err
	}
	s.active[t.ID] = &flight{task: t, owner: owner, last: s.deps.Now(), prompt: msgs}
	out.TaskID = t.ID
	return nil
}

func (s *Service) stop(n *ledger, t *task, reason string) error {
	if t.Root != "" {
		if !s.failTree(t.Root, reason) {
			return errors.New("任务已停止，账本写入失败，请核实结果")
		}
		return errors.New(reason)
	}
	t.interrupt(reason)
	s.drop(t.ID)
	if err := s.commit(n); err != nil {
		return err
	}
	return errors.New(reason)
}
func (s *Service) expire() error {
	var n *ledger
	for id, f := range s.active {
		if f.managed && s.deps.Now().Sub(f.last) < 24*time.Hour {
			continue
		}
		if s.deps.Now().Sub(f.last) < 2*time.Minute {
			continue
		}
		if n == nil {
			n = s.copy()
		}
		for i := range n.Tasks {
			t := &n.Tasks[i]
			if t.live() && (t.ID == id || f.managed && t.Root == f.Root) {
				t.interrupt("执行窗口已离线或任务已到期；请核实结果")
			}
		}
	}
	if n == nil {
		return nil
	}
	if err := s.commit(n); err != nil {
		return err
	}
	for _, t := range n.Tasks {
		if !t.live() {
			s.drop(t.ID)
		}
	}
	return nil
}
func (s *Service) advance(ctx context.Context, r request, owner string, out *reply) error {
	n := s.copy()
	var t *task
	for i := range n.Tasks {
		if n.Tasks[i].ID == r.ID {
			t = &n.Tasks[i]
			break
		}
	}
	f := s.active[r.ID]
	if f == nil || t == nil || !t.live() {
		return errors.New("本次执行已结束，禁止重复操作")
	}
	if f.managed && (r.Op == "round" || r.Op == "cancel" || f.ticket == "" || r.TicketID != f.ticket) {
		return errors.New("请使用当前任务的操作票据")
	}
	if r.Op == "cancel" {
		t.interrupt("已停止；不重放外部操作")
		if err := s.commit(n); err != nil {
			return err
		}
		s.drop(t.ID)
		return nil
	}
	if f.owner != owner {
		return errors.New("请在原执行窗口继续")
	}
	f.last = s.deps.Now()
	if r.Op == "heartbeat" {
		return nil
	}
	if !s.validRoute(n, *t) {
		return s.stop(n, t, "绑定已变化，请重新交办")
	}
	_, configs := s.models()
	cfg, ok := configs[t.Route.Key]
	if !ok {
		return s.stop(n, t, "指定账号或模型不可用，已暂停")
	}
	for _, g := range t.Targets {
		if isGlobalGrant(g) {
			continue
		}
		if !slices.Contains(n.Grants, g) || g.check() != nil {
			return s.stop(n, t, "目标已移除或已变化，未继续")
		}
	}
	if r.Op == "round" {
		if t.Status != "queued" || len(f.pending) > 0 {
			return errors.New("上一轮未结算，不能重复发送")
		}
		if len(t.Targets) == 0 && !t.Browser && len(r.Tools) > 0 {
			return errors.New("没有选定操作目标")
		}
		if t.Rounds >= maxRounds {
			return s.stop(n, t, "已达每任务 8 轮上限")
		}
		used := 0
		for _, prev := range n.Tasks {
			if s.deps.Now().Sub(time.UnixMilli(prev.At)) < 24*time.Hour {
				used += prev.Rounds
			}
		}
		if used >= dailyRounds {
			return s.stop(n, t, "已达 24 小时模型调用上限")
		}
		return s.round(ctx, n, t, f, cfg, r.Tools, out)
	}
	if len(f.pending) == 0 || f.pending[0].Id != r.ToolID {
		return errors.New("该操作未在等待或已处理")
	}
	call := f.pending[0]
	web := strings.HasPrefix(call.Name, "browser_")
	if (web || call.Name == "hidden_browser_read") && !t.Browser {
		return errors.New("本次未授权网页操作")
	}
	if !t.has(r.Target) && !(r.Target == "browser" && t.Browser && web && len(t.Targets) == 0) {
		return errors.New("目标不在本次授权快照内")
	}
	if r.Op == "permit" || r.Op == "check" {
		for _, g := range t.Targets {
			if g.ID == r.Target {
				rules, err := checkedPolicy(g, call)
				if err != nil {
					return err
				}
				out.Rules = rules
			}
		}
	}
	switch r.Op {
	case "permit":
		if t.Status != "waiting" {
			return errors.New("操作已执行或尚未就绪")
		}
		if f.managed && web {
			if n.webBusy() {
				return errors.New("专属网页正被使用，当前请求仍在等待")
			}
			for _, l := range s.leases {
				if l.State != "ready" || l.Owner != owner || l.Target != r.Target {
					return errors.New("专属网页正被使用，当前请求仍在等待")
				}
			}
		}
		t.Status = "executing"
		t.Evidence = append(slices.Clone(t.Evidence), receipt{digest(call.Id, call.Name, r.Target, call.Arguments), call.Name, r.Target, "executing", s.deps.Now().UnixMilli()})
		return s.commit(n)
	case "check", "result":
		if t.Status != "executing" || len(t.Evidence) == 0 || t.Evidence[len(t.Evidence)-1].Target != r.Target {
			return errors.New("操作已变化，请重新核实")
		}
		if r.Op == "check" {
			return nil
		}
		if !slices.Contains([]string{"denied", "error", "returned", "withheld"}, r.Scope) || len(r.Value) > 24000 {
			return errors.New("工具回执无效或超过上限")
		}
		t.Evidence = slices.Clone(t.Evidence)
		t.Evidence[len(t.Evidence)-1].State = r.Scope
		if f.managed && r.Scope != "returned" {
			t.Blocked = true
		}
		t.Status = "waiting"
		if len(f.pending) == 1 {
			t.Status = "queued"
		}
		if err := s.commit(n); err != nil {
			return err
		}
		f.pending = f.pending[1:]
		f.prompt = append(f.prompt, aitransport.Message{Role: "tool", ToolCallId: call.Id, Name: call.Name, Content: "[" + r.Target + " · " + r.Scope + "] " + r.Value})
		if f.managed {
			if t.Blocked {
				for len(f.pending) > 0 {
					f.reply("上次未获授权或未完成，后续调用未执行")
				}
			}
			f.ticket = ""
			s.schedule(t.ID)
		}
		return nil
	}
	return errors.New("未知任务操作")
}
