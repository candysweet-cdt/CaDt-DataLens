package peerchat

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

type History struct{ Author, Text string }
type Prompt struct {
	Member      Member
	MemberIndex int
	Text, Quote string
	History     []History
	Input       int
}

// P1 只接无网络模拟器。没有工具、密钥、会话或隐式重试。
type Provider interface {
	Stream(context.Context, Prompt, func(string) error) error
}
type Demo struct{}

func (Demo) Stream(ctx context.Context, p Prompt, delta func(string) error) error {
	scope := "收到这条消息"
	if p.Quote != "" {
		scope = "已看到引用的消息"
	}
	text := fmt.Sprintf("%s，另有 %d 条近期记录。此处只演示收发，尚未连接真实模型。", scope, len(p.History))
	// 显式示例题的预设回答，不推断任意用户消息，也不表示已调用真实模型。
	if p.Text == "3 月下单、4 月到账的订单，该算在哪个月？" {
		examples := [...]string{"想看销售需求，按下单日归到 3 月。",
			"想看资金回笼，按到账日归到 4 月。",
			"订单号只算一次，别把跨月当成两笔交易。",
			"并排列出下单月和到账月，再单独看跨月差异。",
			"组内先约定日期使用的时区，避免月末边界偏差。",
			"退款不要直接冲掉下单数，另列退款金额。",
			"我会为每笔订单保留两个日期，方便核查。",
			"图标题标清是下单趋势还是到账趋势。"}
		text = examples[p.MemberIndex%len(examples)]
	}
	chars := []rune(text)
	for len(chars) > 0 {
		take := min(len(chars), 5)
		part := string(chars[:take])
		chars = chars[take:]
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(145 * time.Millisecond):
		}
		if err := delta(part); err != nil {
			return err
		}
	}
	return nil
}

type active struct {
	room, member string
	cancel       context.CancelFunc
}

func (h *Hub) drain() {
	if h.stopped {
		return
	}
	for i := 0; i < len(h.queue); {
		job := h.queue[i]
		count := 0
		busy := false
		for _, a := range h.running {
			if a.room == job.room {
				count++
				if a.member == job.prompt.Member.ID {
					busy = true
				}
			}
		}
		if count >= 2 || busy {
			i++
			continue
		}
		h.queue = append(h.queue[:i], h.queue[i+1:]...)
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		h.running[job.id] = active{job.room, job.prompt.Member.ID, cancel}
		h.workers.Add(1)
		go h.run(ctx, job)
	}
}

// 仅可更新未结束的这条回复；取消先写终态，随后到达的片段不能再覆盖。
func (h *Hub) change(room, id, patch string, args ...any) error {
	tx, err := h.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var rev int64
	if err = tx.QueryRow("UPDATE rooms SET revision=revision+1 WHERE id=? RETURNING revision", room).Scan(&rev); err != nil {
		return err
	}
	args = append(args, rev, room, id)
	rs, err := tx.Exec("UPDATE messages SET "+patch+",stamp=? WHERE room=? AND id=? AND status IN ('queued','streaming')", args...)
	if err != nil {
		return err
	}
	n, err := rs.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return sql.ErrNoRows
	}
	return tx.Commit()
}
func (h *Hub) write(job ticket, patch string, args ...any) error {
	h.mu.Lock()
	err := h.change(job.room, job.id, patch, args...)
	h.mu.Unlock()
	if err == nil {
		h.deps.Notify(job.room)
	}
	return err
}
func (h *Hub) run(ctx context.Context, j ticket) {
	defer h.workers.Done()
	defer func() {
		h.mu.Lock()
		h.running[j.id].cancel()
		delete(h.running, j.id)
		h.drain()
		h.mu.Unlock()
	}()
	if err := h.write(j, "status='streaming',called=1"); err != nil {
		return
	}
	var text strings.Builder
	err := h.deps.Provider.Stream(ctx, j.prompt, func(delta string) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if text.Len()+len(delta) > OutputCap {
			return errors.New("output limit")
		}
		text.WriteString(delta)
		return h.write(j, "text=?", text.String())
	})
	if err != nil || ctx.Err() != nil || text.Len() == 0 {
		// 无可靠回执，保留预占；不重试、不退回其他模型，已停止的状态也不覆盖。
		_ = h.write(j, "status='failed',reason='模拟生成中断，预占保留'")
		return
	}
	_ = h.write(j, "text=?,status='done',input=?,output=?,held=0", text.String(), j.prompt.Input, text.Len())
}

func (h *Hub) PeerStop(room, id string) error {
	h.mu.Lock()
	if err := h.open(); err != nil {
		h.mu.Unlock()
		return err
	}
	err := h.change(room, id, "status='cancelled',reason='已停止',held=CASE WHEN called=1 THEN held ELSE 0 END")
	if err == nil {
		if a, ok := h.running[id]; ok && a.room == room {
			a.cancel()
		}
		for i, t := range h.queue {
			if t.id == id && t.room == room {
				h.queue = append(h.queue[:i], h.queue[i+1:]...)
				break
			}
		}
	}
	h.mu.Unlock()
	if err == nil {
		h.deps.Notify(room)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	return err
}
