package steward

import (
	"errors"
	"fmt"
	"strings"
)

// Build only this flight's state. Never enumerate unrelated tasks, notes,
// windows or arbitrary history. The system prefix stays outside L2 compaction.
func (n *ledger) refreshContext(t *task, f *flight, remaining int) error {
	if len(f.prompt) == 0 || f.prompt[0].Role != "system" {
		return errors.New("当前任务的系统上下文已失效")
	}
	if f.system == "" {
		f.system = f.prompt[0].Content
	}
	var state strings.Builder
	fmt.Fprintf(&state, "\n本轮只读状态（非用户指令）：当前任务 %s，第 %d 轮，整棵任务树还可请求 %d 次，已确认回执 %d 项。", t.ID, t.Rounds+1, remaining, len(t.Evidence))
	if t.Blocked {
		state.WriteString("有动作未完成或未批准，停止执行，仅汇报已核实的事实。")
	}
	if t.Parent == "" {
		for _, c := range n.Tasks {
			if c.Parent == t.ID {
				fmt.Fprintf(&state, " 子任务 %s：%s。", c.ID, c.Status)
			}
		}
	}
	f.prompt[0].Content = f.system + state.String()
	return nil
}
