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
	ID       string    `json:"id"`
	At       int64     `json:"at"`
	Route    route     `json:"route"`
	Targets  []grant   `json:"targets"`
	Browser  bool      `json:"browser"`
	User     string    `json:"user"`
	Answer   string    `json:"answer"`
	Status   string    `json:"status"`
	Reason   string    `json:"reason,omitempty"`
	Rounds   int       `json:"rounds"`
	Tokens   int       `json:"tokens"`
	Evidence []receipt `json:"evidence"`
	Memory   []string  `json:"memory"`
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
	case "queued", "thinking", "waiting", "executing":
		return true
	}
	return false
}
func (t *task) interrupt(reason string) {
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
	if len(s.active) >= 4 {
		return errors.New("已有 4 个在途任务，请稍后重试")
	}
	if r.UseBrowser && n.Browser == "" {
		return errors.New("请先绑定专属浏览器")
	}
	ids := slices.Clone(r.Targets)
	slices.Sort(ids)
	gs, err := n.targets(ids)
	if err != nil {
		return err
	}
	if len(gs) > 16 {
		return errors.New("单次最多选择 16 个项目")
	}
	for _, f := range s.active {
		if f.owner == owner {
			return errors.New("此窗口已有任务执行中")
		}
		for _, g := range gs {
			if f.has(g.ID) && g.Scope != "read" {
				return errors.New("目标有编辑任务在途，请先核实其结果")
			}
		}
	}
	t := task{ID: rand.Text(), At: s.deps.Now().UnixMilli(), Route: *n.Binding, Targets: gs, User: v,
		Status: "queued", Browser: r.UseBrowser, Evidence: []receipt{}, Memory: slices.Clone(r.Memory)}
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
		if s.deps.Now().Sub(f.last) < 2*time.Minute {
			continue
		}
		if n == nil {
			n = s.copy()
		}
		for i := range n.Tasks {
			if n.Tasks[i].ID == id {
				n.Tasks[i].interrupt("执行窗口已离线；请核实结果")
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
	if n.Binding == nil || *n.Binding != t.Route {
		return s.stop(n, t, "绑定已变化，请重新交办")
	}
	_, configs := s.models()
	cfg, ok := configs[t.Route.Key]
	if !ok {
		return s.stop(n, t, "指定账号或模型不可用，已暂停")
	}
	for _, g := range t.Targets {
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
		t.Status = "waiting"
		if len(f.pending) == 1 {
			t.Status = "queued"
		}
		if err := s.commit(n); err != nil {
			return err
		}
		f.pending = f.pending[1:]
		f.prompt = append(f.prompt, aitransport.Message{Role: "tool", ToolCallId: call.Id, Name: call.Name, Content: "[" + r.Target + " · " + r.Scope + "] " + r.Value})
		return nil
	}
	return errors.New("未知任务操作")
}
