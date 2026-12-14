// Package steward owns the single global assistant, not a project or a backing directory.
// All writes are serialized by the host. Browser leases, credentials and unfinished tool
// payloads stay in process memory. A restart never repeats a side effect.
package steward

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"datalens/internal/aitransport"
	"datalens/internal/atomfile"
)

type Deps struct {
	legacyProtocol bool // enabled only by v1 compatibility fixtures
	RecordUsage    func(string) error
	Warn           func(string)
	Root           func() string
	Owner          func(context.Context) string
	Config         func() (string, error)
	Now            func() time.Time
	Transport      interface {
		StreamResponse(context.Context, context.CancelCauseFunc, string, aitransport.Config, []aitransport.Message, []aitransport.ToolDef, aitransport.Emitter, int) error
	}
}
type Service struct {
	shutdown, done chan struct{}
	mu             sync.Mutex
	deps           Deps
	file           string
	state          *ledger
	active         map[string]*flight
	leases         map[string]lease
}
type identity struct {
	Kind    string `json:"kind"`
	ID      string `json:"id"`
	Session string `json:"sessionId"`
	Name    string `json:"name"`
}
type ledger struct {
	Limits    Limits    `json:"limits"`
	Notices   []notice  `json:"notices,omitempty"`
	Attempts  []attempt `json:"attempts,omitempty"`
	Watches   []watch   `json:"watches,omitempty"`
	Version   int       `json:"version"`
	Revision  int64     `json:"revision"`
	Identity  identity  `json:"identity"`
	Binding   *route    `json:"binding,omitempty"`
	Browser   string    `json:"browser"`
	Partition string    `json:"partition,omitempty"`
	Grants    []grant   `json:"grants"`
	Tasks     []task    `json:"tasks"`
	Notes     []note    `json:"notes"`
}
type note struct {
	Kind     string `json:"kind,omitempty"`
	Previous string `json:"previous,omitempty"`
	Archived bool   `json:"archived,omitempty"`
	Deleted  bool   `json:"deleted,omitempty"`
	Due      int64  `json:"due,omitempty"`
	Notified bool   `json:"notified,omitempty"`
	ID       string `json:"id"`
	Text     string `json:"text"`
	At       int64  `json:"at"`
	Source   string `json:"source"`
}
type request struct {
	Limits     Limits                `json:"limits"`
	AgentRoute string                `json:"agentRoute"`
	RequestID  string                `json:"requestId"`
	TicketID   string                `json:"ticketId"`
	At         int64                 `json:"at"`
	Daily      bool                  `json:"daily"`
	File       string                `json:"file"`
	Field      string                `json:"field"`
	Expected   string                `json:"expected"`
	Op         string                `json:"op"`
	Revision   int64                 `json:"revision"`
	ID         string                `json:"id"`
	Value      string                `json:"value"`
	Scope      string                `json:"scope"`
	Targets    []string              `json:"targets"`
	Tools      []aitransport.ToolDef `json:"tools"`
	ToolID     string                `json:"toolId"`
	Target     string                `json:"target"`
	UseBrowser bool                  `json:"useBrowser"`
	WebActions bool                  `json:"webActions"`
	Memory     []string              `json:"memory"`
}
type reply struct {
	Candidates []route    `json:"candidates,omitempty"`
	Work       []workItem `json:"work,omitempty"`
	*ledger
	Models   []route                `json:"models,omitempty"`
	TaskID   string                 `json:"taskId,omitempty"`
	Calls    []aitransport.ToolCall `json:"calls,omitempty"`
	Ticket   *lease                 `json:"ticket,omitempty"`
	Rules    json.RawMessage        `json:"rules,omitempty"`
	Browsers []lease                `json:"browsers,omitempty"`
	Owner    string                 `json:"owner,omitempty"`
}

func New(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{deps: d, active: map[string]*flight{}, leases: map[string]lease{}}
}
func (s *Service) open() error {
	if s.state != nil {
		return nil
	}
	if s.deps.Root == nil || !filepath.IsAbs(s.deps.Root()) {
		return errors.New("管家数据目录不可用")
	}
	dir := filepath.Join(s.deps.Root(), "steward")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	s.file = filepath.Join(dir, "state-v1.json")
	raw, err := os.ReadFile(s.file)
	if errors.Is(err, os.ErrNotExist) {
		return s.commit(&ledger{Version: 2, Limits: defaultLimits(), Identity: identity{Kind: "steward_global", ID: rand.Text(), Session: rand.Text(), Name: "甜澄"}, Grants: []grant{}, Tasks: []task{}, Notes: []note{}})
	}
	var st ledger
	if err != nil || json.Unmarshal(raw, &st) != nil || (st.Version != 1 && st.Version != 2) || st.Identity.Kind != "steward_global" || st.Identity.ID == "" || st.Identity.Session == "" {
		return errors.New("管家账本无法读取或版本不兼容，已保留原文件")
	}
	dirty := false
	if st.Version == 1 {
		if err := atomfile.WriteFileAtomicMode(s.file+".pre-dot", raw, 0600); err != nil {
			return errors.New("原账本备份失败，未迁移")
		}
		st.Version = 2
		st.Limits = defaultLimits()
		dirty = true
	}
	if st.Limits.validate() != nil {
		return errors.New("管家预算配置无效，已保留原文件")
	}
	for i := range st.Attempts {
		if st.Attempts[i].State == "pending" {
			st.Attempts[i].State = "unknown"
			dirty = true
		}
	}
	for i := range st.Tasks {
		t := &st.Tasks[i]
		if t.live() {
			t.interrupt("应用已重启，未自动重试")
			dirty = true
		}
	}
	if dirty {
		if err := s.commit(&st); err != nil {
			return err
		}
	} else {
		s.state = &st
	}
	s.flushUsage()
	return nil
}
func (s *Service) commit(next *ledger) error {
	next.Revision++
	raw, err := json.Marshal(next)
	if err != nil {
		return err
	}
	if err = atomfile.WriteFileAtomicMode(s.file, raw, 0600); err != nil {
		return errors.New("管家账本未能写入，已停止本次操作")
	}
	s.state = next
	return nil
}
func (s *Service) copy() *ledger {
	n := *s.state
	n.Watches = append([]watch{}, n.Watches...)
	n.Grants = append([]grant{}, n.Grants...)
	n.Notes = append([]note{}, n.Notes...)
	n.Tasks = append([]task{}, n.Tasks...)
	n.Attempts = append([]attempt(nil), n.Attempts...)
	n.Notices = append([]notice(nil), n.Notices...)
	return &n
}
func (s *Service) models() ([]route, map[string]aitransport.Config) {
	if s.deps.Config != nil {
		if raw, err := s.deps.Config(); err == nil {
			return routes(raw)
		}
	}
	return nil, nil
}

// StewardCommand is the single binding. The caller identity comes from Wails, never
// from a prompt, a window selected in another view, or a field in the JSON request.
func (s *Service) StewardCommand(ctx context.Context, raw string) (string, error) {
	var r request
	if len(raw) > 4<<20 || json.Unmarshal([]byte(raw), &r) != nil {
		return "", errors.New("管家请求无效或过大")
	}
	owner := ""
	if s.deps.Owner != nil {
		owner = s.deps.Owner(ctx)
	}
	if owner == "" {
		return "", errors.New("无法确认管家请求所属窗口")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.open(); err != nil {
		return "", err
	}
	if err := s.expire(); err != nil {
		return "", err
	}
	if r.Op == "usage" {
		// The settings pane needs attribution, not conversations, targets or notes.
		data, err := json.Marshal(s.state.Attempts)
		return string(data), err
	}
	res := reply{Owner: owner}
	if err := s.run(ctx, r, owner, &res); err != nil {
		return "", err
	}
	res.ledger = s.state
	if r.Op == "snapshot" || r.Op == "bind" {
		res.Models, _ = s.models()
		res.Candidates = s.candidates()
		res.Work = s.work(owner)
	}
	for _, l := range s.leases {
		res.Browsers = append(res.Browsers, l)
	}
	data, err := json.Marshal(res)
	return string(data), err
}
func (s *Service) run(ctx context.Context, r request, owner string, out *reply) error {
	switch r.Op {
	case "snapshot":
		return nil
	case "answer", "stop-tree", "queue-message", "compact-tree":
		return s.control(r, owner)
	case "round", "permit", "check", "result", "cancel", "heartbeat":
		return s.advance(ctx, r, owner, out)
	case "open", "ready", "take", "return", "close", "touch":
		return s.browser(r, owner, out)
	}
	if r.Revision != s.state.Revision {
		return errors.New("其他窗口已更新管家，请核对最新状态后重试")
	}
	n := s.copy()
	v := strings.TrimSpace(r.Value)
	switch r.Op {
	case "export-legacy":
		return s.exportLegacy(n)
	case "dispatch":
		return s.dispatch(n, r, owner, out)
	case "limits", "notice-read", "note", "correct", "forget", "purge", "restore", "archive", "defer":
		return s.organize(n, r)
	case "watch", "watch-delete", "watch-read":
		return s.configure(n, r)
	case "bind":
		if len(s.active) != 0 {
			return errors.New("请先结束在途任务再换模型")
		}
		models, _ := s.models()
		n.Binding = nil
		if v != "" {
			for _, m := range models {
				if m.Key == v {
					n.Binding = &m
					break
				}
			}
			if n.Binding == nil {
				return errors.New("账号或模型已变更，请重新选择")
			}
		}
	case "name":
		if v == "" || len([]rune(v)) > 30 {
			return errors.New("请填写 1–30 字的名字")
		}
		n.Identity.Name = v
	case "grant":
		return s.grant(n, v, r.Scope)
	case "revoke":
		for i, g := range n.Grants {
			if g.ID != r.ID {
				continue
			}
			n.Grants = append(n.Grants[:i], n.Grants[i+1:]...)
			for j := range n.Watches {
				w := &n.Watches[j]
				for _, target := range w.Targets {
					if target.ID == g.ID {
						w.Stopped = true
						w.Summary = "目标已撤权，跟进已停止"
						w.Unread = true
					}
				}
			}
			stopped := make(map[string]bool)
			for _, t := range n.Tasks {
				if t.live() && t.Root != "" && t.has(g.ID) {
					stopped[t.Root] = true
				}
			}
			for i := range n.Tasks {
				t := &n.Tasks[i]
				if t.live() && (t.has(g.ID) || stopped[t.Root]) {
					t.interrupt("目标已撤权，未重试")
				}
			}
			if err := s.commit(n); err != nil {
				return err
			}
			for id, f := range s.active {
				if f.has(g.ID) || stopped[f.Root] {
					s.drop(id)
				}
			}
			return nil
		}
		return errors.New("目标不存在")
	case "browser":
		if len(s.leases) > 0 || len(s.active) > 0 {
			return errors.New("请先关闭管家网页并结束在途任务")
		}
		if v != "" && v != "persistent" && v != "temporary" {
			return errors.New("未知的浏览器模式")
		}
		if v != n.Browser {
			n.Partition = rand.Text()
			n.Browser = v
		}
	case "begin":
		if !s.deps.legacyProtocol {
			return errors.New("旧版管家已停用，请重新打开主区管家")
		}
		return s.begin(n, r, owner, out)
	default:
		return errors.New("未知管家操作")
	}
	return s.commit(n)
}
