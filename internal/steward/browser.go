package steward

import (
	"crypto/rand"
	"errors"
	"time"
)

// Leases are process-local: a persistent binding is not a running instance.
// No URLs, credentials, session cookies, or ordinary browser IDs are saved here.
type lease struct {
	ID         string `json:"id"`
	Owner      string `json:"owner"`
	Target     string `json:"target"`
	Profile    string `json:"profile"`
	Tab        string `json:"tab"`
	State      string `json:"state"`
	At         int64  `json:"at"`
	TaskID     string `json:"taskId,omitempty"`
	QuestionID string `json:"questionId,omitempty"`
}

func (n *ledger) webBusy() bool {
	for _, t := range n.Tasks {
		if t.Status == "executing" && t.Browser {
			return true
		}
	}
	return false
}
func (s *Service) browser(r request, owner string, out *reply) error {
	n := s.state
	now := s.deps.Now()
	if n.Browser == "" || n.Partition == "" {
		return errors.New("请先绑定管家浏览器")
	}
	l, ok := s.leases[r.Target]
	if r.Op == "open" {
		for key, v := range s.leases {
			if key != r.Target {
				if v.State == "opening" && v.Tab == "" && now.Sub(time.UnixMilli(v.At)) > time.Minute {
					delete(s.leases, key)
				} else {
					return errors.New("专属网页正被使用，请先归还并关闭原网页")
				}
			}
		}
		if r.Target != "browser" && !isGlobalID(r.Target) {
			if _, err := n.targets([]string{r.Target}); err != nil {
				return err
			}
		}
		if ok && l.State == "opening" && l.Tab == "" && now.Sub(time.UnixMilli(l.At)) > time.Minute {
			delete(s.leases, r.Target)
			ok = false
		}
		if ok {
			return errors.New("该分区已由窗口 " + l.Owner + " 持有，请先关闭原网页")
		}
		generation := rand.Text()
		parts := []any{n.Identity.ID, n.Partition, r.Target}
		if n.Browser == "temporary" {
			parts = append(parts, generation)
		}
		l = lease{ID: generation, Owner: owner, Target: r.Target, Profile: "steward-" + digest(parts...)[:40], State: "opening"}
	} else {
		if !ok || l.Owner != owner || l.ID != r.ID {
			return errors.New("网页所属窗口或代际已变化")
		}
		switch r.Op {
		case "close":
			if l.Tab != "" {
				return errors.New("请先关闭宿主中的网页")
			}
			delete(s.leases, r.Target)
			return nil
		case "ready":
			if l.State != "opening" || l.Tab != r.Value || r.Value == "" || len(r.Value) > 128 {
				return errors.New("专属浏览器尚未就绪")
			}
			for _, v := range s.leases {
				if v.Tab == r.Value && v.ID != l.ID {
					return errors.New("不可复用其他分区的标签页")
				}
			}
			l.Tab = r.Value
			l.State = "ready"
		case "take":
			if l.State != "ready" || n.webBusy() {
				return errors.New("当前网页不能接管")
			}
			if r.TicketID != "" || r.ToolID != "" {
				task := n.byID(r.ToolID)
				f := s.active[r.ToolID]
				if task == nil || task.Prompt == nil || f == nil || f.owner != owner || task.Prompt.Handoff != r.Target || task.Prompt.ID != r.TicketID || len(f.pending) == 0 || f.pending[0].Name != "request_handoff" {
					return errors.New("原接管请求已变化或已撤回")
				}
				l.TaskID, l.QuestionID = task.ID, task.Prompt.ID
			}
			l.State = "user_control"
		case "return":
			if l.State != "user_control" {
				return errors.New("当前网页并非接管状态")
			}
			if l.TaskID != "" {
				if f := s.active[l.TaskID]; f != nil {
					next := s.copy()
					task := next.byID(l.TaskID)
					if task == nil || task.Prompt == nil || task.Prompt.ID != l.QuestionID || f.owner != owner || len(f.pending) == 0 || f.pending[0].Name != "request_handoff" {
						return errors.New("接管任务已变化，未唤醒")
					}
					task.Prompt = nil
					task.Status = "queued"
					if err := s.commit(next); err != nil {
						return err
					}
					f.reply("用户已归还网页；这不表示登录或提交成功，也不构成工具授权。先核对现状。")
					f.last = now
					s.schedule(task.ID)
				}
				l.TaskID, l.QuestionID = "", ""
			}
			l.State = "ready"
		case "touch":
			if l.State != "ready" || l.Tab != r.Value {
				return errors.New("网页已被接管或已关闭")
			}
		default:
			return errors.New("未知浏览器操作")
		}
	}
	l.At = now.UnixMilli()
	s.leases[r.Target] = l
	out.Ticket = &l
	return nil
}
