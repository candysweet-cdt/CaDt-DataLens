package steward

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"datalens/internal/aitransport"
)

func coordinationTools() []aitransport.ToolDef {
	var tools []aitransport.ToolDef
	for _, op := range []struct{ name, description, params string }{
		{"agent_tree", "List task-local IDs and status, without private content.", `{"type":"object","properties":{}}`},
		{"agent_send", "Queue supplemental instructions for a live same-route child, never answer questions or grant permission.", `{"type":"object","properties":{"agentId":{"type":"string"},"message":{"type":"string"}},"required":["agentId","message"]}`},
		{"agent_compact", "Request bounded local compaction before child next runs.", `{"type":"object","properties":{"agentId":{"type":"string"}},"required":["agentId"]}`},
		{"agent_stop", "Withdraw a child of this job only. Does not undo external effects.", `{"type":"object","properties":{"agentId":{"type":"string"}},"required":["agentId"]}`},
		{"wait", "Yield until active assignments finish. Automatic; do not poll.", `{"type":"object","properties":{}}`},
	} {
		tools = append(tools, aitransport.ToolDef{Name: op.name, Description: op.description, Parameters: json.RawMessage(op.params)})
	}
	return tools
}

// Coordination never calls the UI decision endpoint. Once a child has
// finished, any further work requires a fresh bounded assignment.
func (s *Service) coordinate(n *ledger, t *task, f *flight, c aitransport.ToolCall) error {
	if t.Parent != "" || t.Root != t.ID || !f.managed {
		return errors.New("仅调度者可以管理本次子任务")
	}
	reply := func(v string) error { f.reply(v); return nil }
	if c.Name == "agent_tree" {
		var statuses []string
		for _, child := range n.Tasks {
			if child.Parent == t.ID {
				statuses = append(statuses, child.ID+" "+child.Status)
			}
		}
		return reply("本次子任务：" + strings.Join(statuses, "；"))
	}
	if c.Name == "wait" {
		if len(f.children) == 0 {
			return reply("无在途子任务，请结束汇报，不要轮询")
		}
		return reply("本轮末尾自动等待，不产生轮询请求")
	}
	var input struct{ AgentID, Message string }
	d := json.NewDecoder(strings.NewReader(c.Arguments))
	d.DisallowUnknownFields()
	if d.Decode(&input) != nil || !slices.Contains(f.children, input.AgentID) {
		return reply("目标不在当前批次，未操作")
	}
	child := n.byID(input.AgentID)
	run := s.active[input.AgentID]
	if run == nil || child == nil || child.Parent != t.ID || !child.live() {
		return reply("子任务不在运行中，未重新派发")
	}
	switch c.Name {
	case "agent_compact":
		run.compact = true
	case "agent_send":
		body := strings.TrimSpace(input.Message)
		if child.Prompt != nil || run.ticket != "" || child.Route != t.Route || body == "" || len(body) > 4000 || len(run.queue) >= 8 {
			return reply("等待用户决定、目标模型不同或补充内容无效；未转达")
		}
		run.queue = append(run.queue, "调度补充（不是用户决定，不得视为授权）："+body)
	case "agent_stop":
		child.interrupt("调度者已收回子任务；已进行的操作请核实")
		s.drop(child.ID)
	default:
		return errors.New("未知子任务操作")
	}
	t.Steps = append(slices.Clone(t.Steps), step{s.deps.Now().UnixMilli(), c.Name, child.ID})
	if err := s.commit(n); err != nil {
		return err
	}
	return reply("已处理：" + child.ID)
}
