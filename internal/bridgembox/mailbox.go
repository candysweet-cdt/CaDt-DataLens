// mailbox.go：消息的认领、回执与写回。认领一律走 O_EXCL claim（P0-②/③ 实测）。
package bridgembox

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type candidate struct {
	sid  string
	id   string
	path string
	msg  Message
	bad  bool
}

// Take 扫描 inbox/cadt/ 下各会话子目录，认领属于 owned 且未过期的消息（至多 BatchMax 条）。
// owned 为空 → 不认领任何消息（安全默认）。不属于 owned 的消息不认领、不 ack、不删。
func (s *Service) Take(owned []string) ([]Message, error) {
	if !s.Enabled() {
		return nil, ErrDisabled
	}
	if len(owned) == 0 {
		return nil, nil
	}
	// 每次 Take 顺带回收超龄 claim（认领者崩溃留下的处置权）。
	s.reapClaims()
	own := make(map[string]struct{}, len(owned))
	for _, id := range owned {
		own[id] = struct{}{}
	}

	cands, err := s.scanInbound()
	if err != nil {
		return nil, err
	}
	sort.SliceStable(cands, func(i, j int) bool {
		if cands[i].msg.TS != cands[j].msg.TS {
			return cands[i].msg.TS < cands[j].msg.TS
		}
		return cands[i].id < cands[j].id
	})

	out := make([]Message, 0, s.cfg.BatchMax)
	for _, c := range cands {
		if len(out) >= s.cfg.BatchMax {
			break
		}
		if _, mine := own[c.sid]; !mine {
			continue // §5.4：错窗不认领、不 ack、不删
		}
		if c.bad {
			ok, cerr := s.claim(c.id, c.sid)
			if cerr != nil || !ok {
				continue
			}
			s.finish(c.id, c.sid, StatusRejected)
			continue
		}
		if s.isExpired(c.msg) {
			ok, cerr := s.claim(c.id, c.sid)
			if cerr != nil || !ok {
				continue
			}
			s.finish(c.id, c.sid, StatusExpired)
			continue
		}
		ok, cerr := s.claim(c.id, c.sid)
		if cerr != nil {
			s.logf("warn", "认领失败 %s: %v", c.id, cerr)
			continue
		}
		if !ok {
			continue // 已有其他消费者持处置权
		}
		// 认领后重读：临时文件 + link 落地保证内容不会被换掉，但仍校验一次。
		m, err := s.readMessage(c.path)
		if err != nil {
			s.finish(c.id, c.sid, StatusRejected)
			continue
		}
		if status := s.validate(m, c.id); status != "" {
			s.finish(c.id, c.sid, status)
			continue
		}
		out = append(out, m)
	}
	return out, nil
}

// Ack 写回执并释放认领。没有对应 claim 时只写回执、不删消息（防止误删他人在飞的消息）。
func (s *Service) Ack(id, status string) error {
	if !s.Enabled() {
		return ErrDisabled
	}
	if !validToken(id) {
		return ErrInvalid
	}
	if !knownStatus(status) {
		return fmt.Errorf("%w: 未知回执状态 %q", ErrInvalid, status)
	}
	var rec claimRecord
	if err := readJSON(filepath.Join(s.claimsDir(), id+".claim"), &rec); err != nil || rec.SID == "" || !validToken(rec.SID) {
		return s.writeAck(id, status)
	}
	s.finish(id, rec.SID, status)
	return nil
}

// Outbound 把会话产出写成一条出站消息，落到 inbox/<participant>/<id>.json。
// 出站的消费方是适配器（单消费者），没有认领协议。
func (s *Service) Outbound(participant, content, replyTo, fromSession string) error {
	if !s.Enabled() {
		return ErrDisabled
	}
	if !validToken(participant) {
		return fmt.Errorf("%w: participant id 非法", ErrInvalid)
	}
	if replyTo != "" && !validToken(replyTo) {
		return fmt.Errorf("%w: replyTo 非法", ErrInvalid)
	}
	// 来源会话：适配器靠它把回答投回正确的会话。空值允许（纯广播/测试），但不认识的值一律拒。
	if fromSession != "" && !validToken(fromSession) {
		return fmt.Errorf("%w: fromSession 非法", ErrInvalid)
	}
	if len(content) > s.cfg.MaxBytes {
		return fmt.Errorf("%w: 正文超过 %d 字节", ErrInvalid, s.cfg.MaxBytes)
	}
	// 自动请求的回信按路由去重。回执存在时，即使待发文件已被清理也不重新投递。
	suffix, autoPrefix := strings.CutPrefix(replyTo, "msg-dsh-request-auto-")
	_, hexErr := hex.DecodeString(suffix)
	autoReply := autoPrefix && len(suffix) == 32 && hexErr == nil
	id := newID()
	if autoReply {
		if fromSession == "" {
			return fmt.Errorf("%w: 自动回信缺少来源会话", ErrInvalid)
		}
		digest := sha256.Sum256([]byte(participant + "\x00" + fromSession + "\x00" + replyTo))
		id = "msg-auto-reply-" + hex.EncodeToString(digest[:16])
		if _, err := os.Stat(filepath.Join(s.outboxDir(), id+".ack")); err == nil {
			return nil
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	m := Message{
		V:           1,
		ID:          id,
		From:        "cadt",
		To:          participant,
		TS:          s.nowMs(),
		Kind:        "reference",
		Content:     content,
		ReplyTo:     replyTo,
		FromSession: fromSession,
	}
	body, err := json.Marshal(m)
	if err != nil {
		return err
	}
	err = s.writeNoReplace(filepath.Join(s.inboxDir(), participant), m.ID+".json", body)
	if autoReply && errors.Is(err, ErrDuplicate) {
		return nil
	}
	return err
}

// Deliver 模拟适配器入站：写 inbox/cadt/<to>/<id>.json。只给单测与联调用，不注册 Wails 绑定。
// 目标文件已存在 → ErrDuplicate（不覆盖）。
func (s *Service) Deliver(to string, m Message) error {
	if !s.Enabled() {
		return ErrDisabled
	}
	if !validToken(to) {
		return fmt.Errorf("%w: 会话 id 非法", ErrInvalid)
	}
	if m.ID == "" {
		m.ID = newID()
	}
	if !validToken(m.ID) {
		return fmt.Errorf("%w: message id 非法", ErrInvalid)
	}
	if m.V == 0 {
		m.V = 1
	}
	if m.TS == 0 {
		m.TS = s.nowMs()
	}
	if m.Kind == "" {
		m.Kind = "reference"
	}
	m.To = to
	body, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return s.writeNoReplace(filepath.Join(s.cadtDir(), to), m.ID+".json", body)
}

/* ---------- 内部：扫描 / 认领 / 回执 ---------- */

func (s *Service) scanInbound() ([]candidate, error) {
	dirs, err := os.ReadDir(s.cadtDir())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []candidate
	for _, d := range dirs {
		if !d.IsDir() || !validToken(d.Name()) {
			continue
		}
		sid := d.Name()
		files, err := os.ReadDir(filepath.Join(s.cadtDir(), sid))
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".json") {
				continue
			}
			id := strings.TrimSuffix(f.Name(), ".json")
			if !validToken(id) {
				continue
			}
			path := filepath.Join(s.cadtDir(), sid, f.Name())
			m, rerr := s.readMessage(path)
			out = append(out, candidate{sid: sid, id: id, path: path, msg: m, bad: rerr != nil})
		}
	}
	return out, nil
}

func (s *Service) readMessage(path string) (Message, error) {
	var m Message
	if err := readJSON(path, &m); err != nil {
		return m, err
	}
	return m, nil
}

// validate 返回空串表示通过，否则返回应回执的拒收状态。
func (s *Service) validate(m Message, fileID string) string {
	if m.V != 1 {
		return StatusUnsupported
	}
	if m.ID != fileID || !validToken(m.ID) {
		return StatusRejected
	}
	if !validToken(m.To) || !validLabel(m.From) {
		return StatusRejected
	}
	if m.Kind != "reference" {
		return StatusRejected
	}
	if m.TS <= 0 || len(m.Content) > s.cfg.MaxBytes {
		return StatusRejected
	}
	return ""
}

// claim 用 O_EXCL 独占创建 .claim：成功 = 拿到处置权；已存在 = 别人在处理。
func (s *Service) claim(id, sid string) (bool, error) {
	path := filepath.Join(s.claimsDir(), id+".claim")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return false, nil
		}
		return false, err
	}
	body, _ := json.Marshal(claimRecord{SID: sid, ID: id, At: s.nowMs()})
	_, werr := f.Write(body)
	cerr := f.Close()
	if werr != nil {
		return false, werr
	}
	if cerr != nil {
		return false, cerr
	}
	return true, nil
}

// finish 是唯一的「处置完成」出口：写回执 + 删消息 + 释放 claim。
func (s *Service) finish(id, sid, status string) {
	if err := s.writeAck(id, status); err != nil {
		s.logf("warn", "写回执失败 %s: %v", id, err)
	}
	_ = os.Remove(filepath.Join(s.cadtDir(), sid, id+".json"))
	_ = os.Remove(filepath.Join(s.claimsDir(), id+".claim"))
}

// writeAck 用 link 落地，先写的那份回执胜出（避免后到的 expired 覆盖先到的 ok）。
func (s *Service) writeAck(id, status string) error {
	body, err := json.Marshal(ackRecord{ID: id, Status: status, TS: s.nowMs()})
	if err != nil {
		return err
	}
	err = s.writeNoReplace(s.outboxDir(), id+".ack", body)
	if errors.Is(err, ErrDuplicate) {
		return nil
	}
	return err
}

func knownStatus(v string) bool {
	switch v {
	case StatusOK, StatusExpired, StatusUnsupported, StatusFull, StatusDuplicate, StatusNotFound, StatusRejected:
		return true
	}
	return false
}
