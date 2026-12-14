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
	Warn      func(string)
	Root      func() string
	Owner     func(context.Context) string
	Config    func() (string, error)
	Now       func() time.Time
	Transport interface {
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
	Watches   []watch  `json:"watches,omitempty"`
	Version   int      `json:"version"`
	Revision  int64    `json:"revision"`
	Identity  identity `json:"identity"`
	Binding   *route   `json:"binding,omitempty"`
	Browser   string   `json:"browser"`
	Partition string   `json:"partition,omitempty"`
	Grants    []grant  `json:"grants"`
	Tasks     []task   `json:"tasks"`
	Notes     []note   `json:"notes"`
}
type note struct {
	ID     string `json:"id"`
	Text   string `json:"text"`
	At     int64  `json:"at"`
	Source string `json:"source"`
}
type request struct {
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
	Memory     []string              `json:"memory"`
}
type reply struct {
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
		return s.commit(&ledger{Version: 1, Identity: identity{Kind: "steward_global", ID: rand.Text(), Session: rand.Text(), Name: "甜澄"}, Grants: []grant{}, Tasks: []task{}, Notes: []note{}})
	}
	var st ledger
	if err != nil || json.Unmarshal(raw, &st) != nil || st.Version != 1 || st.Identity.Kind != "steward_global" || st.Identity.ID == "" || st.Identity.Session == "" {
		return errors.New("管家账本无法读取或版本不兼容，已保留原文件")
	}
	dirty := false
	for i := range st.Tasks {
		t := &st.Tasks[i]
		if t.live() {
			t.interrupt("应用已重启，未自动重试")
			dirty = true
		}
	}
	if dirty {
		return s.commit(&st)
	}
	s.state = &st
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
	res := reply{Owner: owner}
	if err := s.run(ctx, r, owner, &res); err != nil {
		return "", err
	}
	res.ledger = s.state
	if r.Op == "snapshot" || r.Op == "bind" {
		res.Models, _ = s.models()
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
			for i := range n.Tasks {
				t := &n.Tasks[i]
				if t.live() && t.has(g.ID) {
					t.interrupt("目标已撤权，未重试")
				}
			}
			if err := s.commit(n); err != nil {
				return err
			}
			for id, f := range s.active {
				if f.has(g.ID) {
					s.drop(id)
				}
			}
			return nil
		}
		return errors.New("目标不存在")
	case "note":
		if v == "" || len([]rune(v)) > 500 || len(n.Notes) >= 100 {
			return errors.New("记忆需为 1–500 字，最多 100 条")
		}
		n.Notes = append(n.Notes, note{rand.Text(), v, s.deps.Now().UnixMilli(), "用户手动添加"})
	case "forget":
		if len(s.active) > 0 {
			return errors.New("请先结束在途任务再忘记")
		}
		for i, e := range n.Notes {
			if e.ID == r.ID {
				n.Notes = append(n.Notes[:i], n.Notes[i+1:]...)
				break
			}
		}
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
		return s.begin(n, r, owner, out)
	default:
		return errors.New("未知管家操作")
	}
	return s.commit(n)
}
