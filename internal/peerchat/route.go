package peerchat

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

type Send struct {
	Room     string   `json:"room"`
	ClientID string   `json:"clientId"`
	Text     string   `json:"text"`
	Mode     string   `json:"mode"`
	Mentions []string `json:"mentions"`
	ReplyTo  string   `json:"replyTo"`
}
type Receipt struct {
	ID      string   `json:"id"`
	Targets []string `json:"targets"`
}
type ticket struct {
	room, id string
	prompt   Prompt
}

func choose(r Room, s Send, turn int, quoted string) ([]Member, string, error) {
	if len(s.Mentions) > 0 && s.Mode != "selected" {
		return nil, "", errors.New("点名与发送范围不一致")
	}
	switch s.Mode {
	case "share":
		return nil, "仅分享", nil
	case "all":
		return r.Members, "全体各答一次", nil
	case "auto":
		for _, m := range r.Members {
			if m.ID == quoted {
				return []Member{m}, "延续引用的话题", nil
			}
		}
		return []Member{r.Members[turn%len(r.Members)]}, "轮流接话", nil
	case "selected":
		if len(s.Mentions) == 0 || len(s.Mentions) > 32 {
			return nil, "", errors.New("请选择要点名的成员")
		}
		wanted := map[string]bool{}
		for _, id := range s.Mentions {
			wanted[id] = true
		}
		var out []Member
		for _, m := range r.Members {
			if wanted[m.ID] {
				out = append(out, m)
				delete(wanted, m.ID)
			}
		}
		if len(wanted) > 0 {
			return nil, "", errors.New("被点名成员已失效，未改派")
		}
		return out, "你点名了这些成员", nil
	default:
		return nil, "", errors.New("无效的发送范围")
	}
}

// 合成供应商使用显式口径：UTF-8 字节数作保守估算，绝不显示成真实账单。
// 一次发送只构建一个不可变话题快照。同行互相独立，不把模型内容解析成指令。
func contextFor(tx *sql.Tx, s Send) (Prompt, string, error) {
	p := Prompt{Text: s.Text}
	var author string
	if s.ReplyTo != "" {
		err := tx.QueryRow("SELECT member,text FROM messages WHERE room=? AND id=? AND status='done'", s.Room, s.ReplyTo).Scan(&author, &p.Quote)
		if err != nil {
			return p, "", errors.New("引用必须是本群内已完成的消息")
		}
	}
	p.Input = 600 + len(p.Text) + len(p.Quote)
	if p.Input > InputCap {
		return p, "", errors.New("正文和引用超出试用输入上限，请分段发送")
	}
	rows, err := tx.Query(`SELECT member,text FROM messages WHERE room=? AND status='done' AND id<>? ORDER BY seq DESC LIMIT 12`, s.Room, s.ReplyTo)
	if err != nil {
		return p, "", err
	}
	defer rows.Close()
	for rows.Next() {
		var item History
		if err = rows.Scan(&item.Author, &item.Text); err != nil {
			return p, "", err
		}
		size := len(item.Text) + len(item.Author) + 8
		if p.Input+size > InputCap {
			break
		}
		p.History = append([]History{item}, p.History...)
		p.Input += size
	}
	return p, author, rows.Err()
}

func (h *Hub) PeerSend(s Send) (Receipt, error) {
	h.mu.Lock()
	result, created, err := h.enqueue(s)
	h.mu.Unlock()
	if err == nil && created {
		h.deps.Notify(s.Room)
	}
	return result, err
}
func (h *Hub) enqueue(s Send) (Receipt, bool, error) {
	var out Receipt
	if strings.TrimSpace(s.Text) == "" || len(s.Text) > 12000 || !utf8.ValidString(s.Text) || len(s.ClientID) > 96 || strings.TrimSpace(s.ClientID) == "" {
		return out, false, errors.New("消息不能为空或过长，且需要发送标识")
	}
	if err := h.open(); err != nil {
		return out, false, err
	}
	tx, err := h.db.Begin()
	if err != nil {
		return out, false, err
	}
	defer tx.Rollback()
	r, rev, turn, err := loadRoom(tx, s.Room)
	if err != nil {
		return out, false, err
	}
	var raw, prevText, prevReply, prevMode string
	err = tx.QueryRow("SELECT id,targets,text,reply,mode FROM messages WHERE room=? AND client=?", s.Room, s.ClientID).Scan(&out.ID, &raw, &prevText, &prevReply, &prevMode)
	if err == nil {
		if err = json.Unmarshal([]byte(raw), &out.Targets); err != nil {
			return out, false, err
		}
		if prevText != s.Text || prevReply != s.ReplyTo || prevMode != s.Mode {
			return out, false, errors.New("发送标识已被占用，请刷新")
		}
		if s.Mode == "selected" {
			list, _, e := choose(r, s, 0, "")
			if e != nil || len(list) != len(out.Targets) {
				return out, false, errors.New("收件人已改变")
			}
			for i, m := range list {
				if m.ID != out.Targets[i] {
					return out, false, errors.New("收件人已改变")
				}
			}
		}
		return out, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return out, false, err
	}
	p, author, err := contextFor(tx, s)
	if err != nil {
		return out, false, err
	}
	targets, reason, err := choose(r, s, turn, author)
	if err != nil {
		return out, false, err
	}
	day := today()
	u, err := usage(tx, r.ID, day)
	if err != nil {
		return out, false, err
	}
	held := p.Input + OutputCap
	total := held * len(targets)
	if total > RootCap || total+u.Input+u.Output+u.Held > DailyCap {
		return out, false, fmt.Errorf("预算不足（需预占 %d），请减少人数或仅分享", total)
	}
	out.ID = uid()
	out.Targets = []string{}
	for _, m := range targets {
		out.Targets = append(out.Targets, m.ID)
	}
	data, _ := json.Marshal(out.Targets)
	rev++
	if s.Mode == "auto" && author == "" {
		turn++
	}
	if _, err = tx.Exec("UPDATE rooms SET revision=?,turn=? WHERE id=?", rev, turn, r.ID); err != nil {
		return out, false, err
	}
	if _, err = tx.Exec(`INSERT INTO messages(id,room,client,text,reply,mode,targets,status,reason,stamp,day)
 VALUES(?,?,?,?,?,?,?,'done',?,?,?)`, out.ID, r.ID, s.ClientID, s.Text, s.ReplyTo, s.Mode, string(data), reason, rev, day); err != nil {
		return out, false, err
	}
	var items []ticket
	for _, m := range targets {
		id := uid()
		_, err = tx.Exec(`INSERT INTO messages(id,room,member,text,reply,mode,targets,status,reason,stamp,day,held)
 VALUES(?,?,?,'',?,'answer','[]','queued',?,?,?,?)`, id, r.ID, m.ID, out.ID, reason, rev, day, held)
		if err != nil {
			return out, false, err
		}
		p.Member = m
		for index, member := range r.Members {
			if member.ID == m.ID {
				p.MemberIndex = index
				break
			}
		}
		items = append(items, ticket{r.ID, id, p})
	}
	if err = tx.Commit(); err != nil {
		return out, false, err
	}
	h.queue = append(h.queue, items...)
	h.drain()
	return out, true, nil
}
