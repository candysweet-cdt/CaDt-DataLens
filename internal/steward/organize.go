package steward

import (
	"crypto/rand"
	"errors"
	"slices"
	"strings"
	"time"
)

type notice struct {
	ID     string `json:"id"`
	At     int64  `json:"at"`
	Ref    string `json:"ref"`
	Text   string `json:"text"`
	Unread bool   `json:"unread"`
}

func (n *ledger) announce(now time.Time, ref, text string) {
	id := digest(ref, now.UnixMilli())
	for _, m := range n.Notices {
		if m.ID == id {
			return
		}
	}
	n.Notices = append(n.Notices, notice{id, now.UnixMilli(), ref, text, true})
}
func (n *ledger) clearNotices(ref string) {
	n.Notices = slices.DeleteFunc(n.Notices, func(m notice) bool { return m.Ref == ref })
}
func (s *Service) organize(n *ledger, r request) error {
	now := s.deps.Now()
	v := strings.TrimSpace(r.Value)
	if r.Op == "limits" {
		if err := r.Limits.validate(); err != nil {
			return err
		}
		n.Limits = r.Limits
		return s.commit(n)
	}
	if r.Op == "notice-read" {
		if r.ID == "all" {
			for i := range n.Watches {
				n.Watches[i].Unread = false
			}
		}
		for i := range n.Notices {
			m := &n.Notices[i]
			if m.ID == r.ID || r.ID == "all" {
				m.Unread = false
			}
		}
		return s.commit(n)
	}
	i := slices.IndexFunc(n.Notes, func(e note) bool { return e.ID == r.ID })
	if r.Op != "note" && i < 0 {
		return errors.New("记忆已变更")
	}
	if r.Op != "note" {
		for _, f := range s.active {
			if slices.Contains(f.Memory, r.ID) {
				return errors.New("请先停止使用这条记忆的任务")
			}
		}
	}
	if r.Op == "note" || r.Op == "correct" {
		if v == "" || len([]rune(v)) > 500 {
			return errors.New("记忆需为 1–500 字")
		}
		kind := r.Scope
		if kind == "" {
			kind = "preference"
		}
		if kind != "fact" && kind != "event" && kind != "preference" {
			return errors.New("未知记忆类型")
		}
		if kind == "event" && r.At <= now.UnixMilli() {
			return errors.New("请为承诺指定将来的时间")
		}
		if kind != "event" {
			r.At = 0
		}
		for _, e := range n.Notes {
			if e.ID != r.ID && !e.Deleted && !e.Archived && e.Text == v && e.Kind == kind && e.Due == r.At {
				return errors.New("已有相同记忆")
			}
		}
		item := note{ID: rand.Text(), Text: v, Source: "用户确认", Kind: kind, At: now.UnixMilli(), Due: r.At}
		if r.Op == "correct" {
			if n.Notes[i].Deleted || n.Notes[i].Archived {
				return errors.New("请先恢复记忆")
			}
			n.Notes[i].Archived = true
			item.Previous = r.ID
			n.clearNotices(r.ID)
		} else if len(n.Notes) >= 500 {
			return errors.New("请先清理归档后再添加")
		}
		n.Notes = append(n.Notes, item)
	} else {
		e := &n.Notes[i]
		switch r.Op {
		case "forget":
			e.Deleted = true
		case "archive":
			e.Archived = true
		case "restore":
			if e.Due > 0 && e.Due <= now.UnixMilli() {
				return errors.New("到期承诺请改为新的提醒时间")
			}
			for _, other := range n.Notes {
				if other.Previous == e.ID && !other.Archived && !other.Deleted {
					return errors.New("存在更新版本，请先归档新版")
				}
			}
			e.Deleted = false
			e.Archived = false
		case "defer":
			if e.Kind != "event" || e.Deleted || r.At <= now.UnixMilli() {
				return errors.New("请指定未来时间")
			}
			e.Due = r.At
			e.Notified = false
			e.Archived = false
		case "purge":
			if !e.Deleted {
				return errors.New("请先忘记记忆")
			}
			n.Notes = slices.Delete(n.Notes, i, i+1)
		default:
			return errors.New("未知记忆操作")
		}
		n.clearNotices(r.ID)
	}
	return s.commit(n)
}
func (n *ledger) dueNotes(now time.Time) bool {
	changed := false
	for i := range n.Notes {
		e := &n.Notes[i]
		if e.Kind == "event" && !e.Deleted && !e.Archived && !e.Notified && e.Due > 0 && e.Due <= now.UnixMilli() {
			e.Notified = true
			n.announce(now, e.ID, "到约定时间了："+e.Text)
			changed = true
		}
	}
	return changed
}
