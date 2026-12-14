// Package peerchat 是自愿开启的平等群聊。仅使用专用房间和合成供应商，
// 不接触旧群、单聊、用户资料或工具。一个进程内的所有窗口共享一个 Hub。
package peerchat

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	_ "modernc.org/sqlite"
)

const (
	InputCap  = 2600
	OutputCap = 400
	RootCap   = 16000
	DailyCap  = 200000
)

type Member struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}
type Room struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Members []Member `json:"members"`
}
type Message struct {
	ID       string   `json:"id"`
	Seq      int64    `json:"seq"`
	MemberID string   `json:"memberId"`
	Text     string   `json:"text"`
	ReplyTo  string   `json:"replyTo"`
	Mode     string   `json:"mode"`
	Targets  []string `json:"targets"`
	Status   string   `json:"status"`
	Reason   string   `json:"reason"`
	Input    int      `json:"input"`
	Output   int      `json:"output"`
	Held     int      `json:"held"`
}
type Usage struct {
	Calls  int `json:"calls"`
	Input  int `json:"input"`
	Output int `json:"output"`
	Held   int `json:"held"`
	Limit  int `json:"limit"`
}
type Snapshot struct {
	Room     Room      `json:"room"`
	Revision int64     `json:"revision"`
	Messages []Message `json:"messages"`
	Usage    Usage     `json:"usage"`
}
type Deps struct {
	Root func() string
	// 仅通知变更，不广播消息正文。各窗口按游标拉取自己的房间。
	Notify   func(string)
	Provider Provider
}
type Hub struct {
	deps    Deps
	mu      sync.Mutex
	db      *sql.DB
	stopped bool
	running map[string]active
	queue   []ticket
	workers sync.WaitGroup
}

func New(d Deps) *Hub {
	if d.Root == nil || d.Notify == nil || d.Provider == nil {
		panic("peerchat: missing dependencies")
	}
	return &Hub{deps: d, running: make(map[string]active)}
}
func uid() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}
func today() string { return time.Now().Format("2006-01-02") }

// 所有对外操作在 mu 下串行，供应商请求在锁外执行。独占连接只在首次试用时打开。
// 不将第二个进程当成崩溃恢复者，避免重复派发；Wails 多窗口共用同一连接。
func (h *Hub) open() error {
	if h.stopped {
		return errors.New("试用服务已关闭")
	}
	if h.db != nil {
		return nil
	}
	root := h.deps.Root()
	if root == "" || !filepath.IsAbs(root) {
		return errors.New("群聊存储目录不可用")
	}
	dir := filepath.Join(root, "peerchat-v3")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", filepath.Join(dir, "rooms.sqlite"))
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if _, err = db.Exec(`PRAGMA locking_mode=EXCLUSIVE;
 PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,title TEXT NOT NULL,members TEXT NOT NULL,revision INTEGER DEFAULT 0,turn INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS messages(
 seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,room TEXT NOT NULL REFERENCES rooms(id),
 client TEXT, member TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, reply TEXT NOT NULL, mode TEXT NOT NULL,
 targets TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, stamp INTEGER NOT NULL,
 day TEXT NOT NULL, called INTEGER DEFAULT 0, input INTEGER DEFAULT 0, output INTEGER DEFAULT 0, held INTEGER DEFAULT 0,
 UNIQUE(room,client));
 CREATE INDEX IF NOT EXISTS changes ON messages(room,stamp);
 CREATE INDEX IF NOT EXISTS spend ON messages(room,day);
 BEGIN IMMEDIATE;
 UPDATE rooms SET revision=revision+1 WHERE EXISTS(SELECT 1 FROM messages WHERE room=rooms.id AND status IN ('queued','streaming'));
 UPDATE messages SET status='interrupted',reason='上次进程已结束，未重发',held=CASE WHEN called=1 THEN held ELSE 0 END,
 stamp=(SELECT revision FROM rooms WHERE id=room) WHERE status IN ('queued','streaming');
 COMMIT;`); err != nil {
		db.Close()
		return fmt.Errorf("打开群聊试用库失败（请确认无其他进程占用）: %w", err)
	}
	h.db = db
	return nil
}

func Close(h *Hub) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.stopped = true
	for _, a := range h.running {
		a.cancel()
	}
	h.mu.Unlock()
	h.workers.Wait()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.db != nil {
		h.db.Close()
		h.db = nil
	}
}

func (h *Hub) PeerRoomCreate(title string, names []string) (Room, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	title = strings.TrimSpace(title)
	if title == "" || utf8.RuneCountInString(title) > 60 || len(names) < 2 || len(names) > 8 {
		return Room{}, errors.New("请输入群名和 2–8 位成员")
	}
	r := Room{ID: uid(), Title: title}
	for _, n := range names {
		n = strings.TrimSpace(n)
		if n == "" || utf8.RuneCountInString(n) > 24 || strings.ContainsAny(n, "\r\n@") {
			return Room{}, errors.New("成员昵称须为 1–24 字且不含 @ 或换行")
		}
		r.Members = append(r.Members, Member{ID: uid(), Name: n})
	}
	if err := h.open(); err != nil {
		return Room{}, err
	}
	raw, _ := json.Marshal(r.Members)
	if _, err := h.db.Exec("INSERT INTO rooms(id,title,members) VALUES(?,?,?)", r.ID, r.Title, string(raw)); err != nil {
		return Room{}, err
	}
	return r, nil
}

func (h *Hub) PeerRooms() ([]Room, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.open(); err != nil {
		return nil, err
	}
	rows, err := h.db.Query("SELECT id,title,members FROM rooms ORDER BY rowid DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Room{}
	for rows.Next() {
		var r Room
		var raw string
		if err = rows.Scan(&r.ID, &r.Title, &raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &r.Members); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

type queryer interface{ QueryRow(string, ...any) *sql.Row }

func loadRoom(q queryer, id string) (r Room, rev int64, turn int, err error) {
	var raw string
	err = q.QueryRow("SELECT id,title,members,revision,turn FROM rooms WHERE id=?", id).Scan(&r.ID, &r.Title, &raw, &rev, &turn)
	if err == nil {
		err = json.Unmarshal([]byte(raw), &r.Members)
	}
	return
}
func usage(q queryer, id, day string) (u Usage, err error) {
	u.Limit = DailyCap
	err = q.QueryRow(`SELECT COALESCE(SUM(called),0),COALESCE(SUM(input),0),COALESCE(SUM(output),0),COALESCE(SUM(held),0)
 FROM messages WHERE room=? AND day=?`, id, day).Scan(&u.Calls, &u.Input, &u.Output, &u.Held)
	return
}

// 读的是投影增量：同一条消息更新十次也只返回当前状态，seq 保证顺序。
func (h *Hub) PeerSnapshot(room string, after int64) (Snapshot, error) {
	return h.snapshot(room, after)
}

func (h *Hub) snapshot(room string, after int64) (s Snapshot, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err = h.open(); err != nil {
		return
	}
	s.Room, s.Revision, _, err = loadRoom(h.db, room)
	if err != nil {
		return
	}
	if after < 0 || after > s.Revision {
		return s, errors.New("版本已过期，请重新加载")
	}
	if s.Usage, err = usage(h.db, room, today()); err != nil {
		return
	}
	s.Messages = []Message{}
	rows, e := h.db.Query(`SELECT id,seq,member,text,reply,mode,targets,status,reason,input,output,held FROM messages WHERE room=? AND stamp>? ORDER BY seq`, room, after)
	if e != nil {
		return s, e
	}
	defer rows.Close()
	for rows.Next() {
		var m Message
		var raw string
		if err = rows.Scan(&m.ID, &m.Seq, &m.MemberID, &m.Text, &m.ReplyTo, &m.Mode, &raw, &m.Status, &m.Reason, &m.Input, &m.Output, &m.Held); err != nil {
			return
		}
		if err = json.Unmarshal([]byte(raw), &m.Targets); err != nil {
			return
		}
		s.Messages = append(s.Messages, m)
	}
	err = rows.Err()
	return
}
