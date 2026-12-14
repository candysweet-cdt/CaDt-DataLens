package steward

import (
	"crypto/rand"
	"errors"
	"time"
)

// Leases are process-local: a persistent binding is not a running instance.
// No URLs, credentials, session cookies, or ordinary browser IDs are saved here.
type lease struct {
	ID      string `json:"id"`
	Owner   string `json:"owner"`
	Target  string `json:"target"`
	Profile string `json:"profile"`
	Tab     string `json:"tab"`
	State   string `json:"state"`
	At      int64  `json:"at"`
}

func (s *Service) browser(r request, owner string, out *reply) error {
	n := s.state
	now := s.deps.Now()
	if n.Browser == "" || n.Partition == "" {
		return errors.New("请先绑定管家浏览器")
	}
	l, ok := s.leases[r.Target]
	if r.Op == "open" {
		if r.Target != "browser" {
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
			if l.State != "ready" {
				return errors.New("当前网页不能接管")
			}
			l.State = "user_control"
		case "return":
			if l.State != "user_control" {
				return errors.New("当前网页并非接管状态")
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
