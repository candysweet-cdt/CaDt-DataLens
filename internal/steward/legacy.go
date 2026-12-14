package steward

import (
	"encoding/json"
	"errors"
	"slices"

	"datalens/internal/atomfile"
)

// Write a separate v1-compatible snapshot. The live ledger and migration
// backup are never replaced. In v1 the history loader cannot distinguish
// delegated reports from ordinary turns: exclude them from model history.
func (s *Service) exportLegacy(n *ledger) error {
	if len(s.active) != 0 || len(s.leases) != 0 {
		return errors.New("请先结束在途任务并关闭专属网页")
	}
	n.Version = 1
	n.Notes = slices.DeleteFunc(n.Notes, func(e note) bool {
		return e.Deleted || e.Archived || e.Kind == "event"
	})
	n.Tasks = slices.DeleteFunc(n.Tasks, func(t task) bool { return t.Parent != "" })
	for i := range n.Tasks {
		t := &n.Tasks[i]
		if t.live() {
			return errors.New("存在未结算任务，无法导出")
		}
		if t.Root != "" {
			t.Rounds = 0
			for _, a := range n.Attempts {
				if a.Root == t.ID {
					t.Rounds++
				}
			}
			if len(t.Steps) > 0 || t.AgentRoute != nil {
				t.Status = "partial"
				t.Reason = "来自新版管家的任务，仅供核对"
			}
		}
	}
	for i := range n.Watches {
		n.Watches[i].Stopped = true
	}
	n.Attempts = nil
	n.Notices = nil
	n.Binding = nil
	n.Browser = ""
	n.Partition = ""
	n.Grants = []grant{}
	raw, err := json.Marshal(n)
	if err != nil {
		return err
	}
	if err = atomfile.WriteFileAtomicMode(s.file+".v1-safe-export", raw, 0600); err != nil {
		return errors.New("未能写入旧版副本，请检查目录权限和剩余空间")
	}
	return nil
}
