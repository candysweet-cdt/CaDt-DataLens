package steward

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Background work deliberately has no model, tool registry or shell callback.
// Only fixed, user-created local checks can run without a foreground decision.
type watch struct {
	ID       string  `json:"id"`
	Kind     string  `json:"kind"`
	Title    string  `json:"title"`
	At       int64   `json:"at"`
	Minute   int     `json:"minute"`
	Daily    bool    `json:"daily"`
	File     string  `json:"file,omitempty"`
	Field    string  `json:"field,omitempty"`
	Expected string  `json:"expected,omitempty"`
	Targets  []grant `json:"targets"`
	Last     int64   `json:"last,omitempty"`
	Summary  string  `json:"summary,omitempty"`
	Unread   bool    `json:"unread"`
	Stopped  bool    `json:"stopped"`
}

func (s *Service) configure(n *ledger, r request) error {
	switch r.Op {
	case "watch-read", "watch-delete":
		for i, w := range n.Watches {
			if w.ID != r.ID {
				continue
			}
			if r.Op == "watch-read" {
				n.Watches[i].Unread = false
				for j := range n.Notices {
					if n.Notices[j].Ref == w.ID {
						n.Notices[j].Unread = false
					}
				}
			} else {
				n.Watches = append(n.Watches[:i], n.Watches[i+1:]...)
				n.clearNotices(r.ID)
			}
			return s.commit(n)
		}
		return errors.New("该跟进项已不存在")
	}
	if len(n.Watches) >= 64 {
		return errors.New("最多保留 64 条跟进，请先清理停用项")
	}
	now := s.deps.Now()
	w := watch{ID: rand.Text(), Title: strings.TrimSpace(r.Value), Kind: r.Scope, At: r.At, Daily: r.Daily}
	if w.Title == "" || len([]rune(w.Title)) > 120 || w.At <= now.UnixMilli() {
		return errors.New("请指定后续时间和 1–120 字标题")
	}
	at := time.UnixMilli(w.At).In(now.Location())
	w.Minute = at.Hour()*60 + at.Minute()
	switch w.Kind {
	case "reminder":
		if len(r.Targets) > 0 {
			return errors.New("提醒不使用任何项目")
		}
	case "report":
		path := strings.TrimSpace(r.File)
		if !filepath.IsLocal(path) || strings.Contains(path, ":") || !strings.EqualFold(filepath.Ext(path), ".json") || len(path) > 512 ||
			len(r.Targets) == 0 || len(r.Targets) > 16 {
			return errors.New("请勾选目标，并指定项目内 JSON 报告的相对路径")
		}
		for _, part := range strings.Split(filepath.ToSlash(path), "/") {
			if part == "" || strings.HasPrefix(part, ".") {
				return errors.New("报告路径不能包含隐藏目录或回退段")
			}
		}
		if strings.TrimSpace(r.Field) == "" || r.Expected == "" || len(r.Field) > 80 || len(r.Expected) > 100 {
			return errors.New("请填写顶层字段和期望值")
		}
		gs, err := n.targets(r.Targets)
		if err != nil {
			return err
		}
		w.Targets = gs
		w.File = path
		w.Field = r.Field
		w.Expected = r.Expected
	default:
		return errors.New("后台仅支持到点提醒或本机报告检查")
	}
	n.Watches = append(n.Watches, w)
	return s.commit(n)
}

// nextLocal never fires twice on a repeated wall clock hour. For a skipped
// local time, choose the first valid minute after the gap on the next date.
func nextLocal(now time.Time, minute int) time.Time {
	next := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, now.Location())
	day := next.Day()
	for i := 0; i < 26*60; i++ {
		if next.Day() != day || next.Hour()*60+next.Minute() >= minute {
			return next
		}
		next = next.Add(time.Minute)
	}
	return next
}
func checkReport(g grant, w watch) string {
	if g.check() != nil {
		return "目标离线或授权已变化"
	}
	d, err := os.OpenRoot(g.Root)
	if err != nil {
		return "项目离线"
	}
	defer d.Close()
	if checkPath(g.Root, d, w.File) != nil {
		return "路径已变化"
	}
	st, err := d.Lstat(w.File)
	if err != nil || !st.Mode().IsRegular() || st.Size() > 256<<10 {
		return "报告缺失或超过 256 KB"
	}
	f, err := d.Open(w.File)
	if err != nil {
		return "无法读取报告"
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, (256<<10)+1))
	var data map[string]any
	if err != nil || len(b) > 256<<10 || json.Unmarshal(b, &data) != nil {
		return "无法解析报告"
	}
	value, ok := data[w.Field]
	if !ok {
		return "缺少状态字段"
	}
	var text string
	switch v := value.(type) {
	case string:
		text = v
	case bool, float64:
		raw, _ := json.Marshal(v)
		text = string(raw)
	default:
		return "状态不是单个值"
	}
	if text != w.Expected {
		return "状态与期望不符"
	}
	return ""
}

func (s *Service) sweep() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	// A fresh install never using the feature has no ledger to create on startup.
	if s.state == nil {
		if s.deps.Root == nil {
			return nil
		}
		if _, err := os.Stat(filepath.Join(s.deps.Root(), "steward", "state-v1.json")); errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err := s.open(); err != nil {
			return err
		}
	}
	if err := s.expire(); err != nil {
		return err
	}
	now := s.deps.Now()
	var n *ledger
	if len(s.state.Notes) > 0 {
		if updates := s.copy(); updates.dueNotes(now) {
			n = updates
		}
	}
	for i, rule := range s.state.Watches {
		if rule.Stopped || now.UnixMilli() < rule.At {
			continue
		}
		if n == nil {
			n = s.copy()
		}
		w := &n.Watches[i]
		w.Last = now.UnixMilli()
		w.Stopped = !w.Daily
		if w.Daily {
			w.At = nextLocal(now, w.Minute).UnixMilli()
		}
		if w.Kind == "reminder" {
			w.Summary = "提醒已到"
			n.announce(now, w.ID, "提醒："+w.Title)
			w.Unread = true
			continue
		}
		issues := []string{}
		for _, g := range w.Targets {
			if !slices.Contains(n.Grants, g) {
				w.Stopped = true
				issues = append(issues, "目标已撤权")
				continue
			}
			if reason := checkReport(g, *w); reason != "" {
				issues = append(issues, g.Root+" · "+reason)
			}
		}
		result := strings.Join(issues, "；")
		if result == "" {
			result = "检查正常"
		}
		if w.Summary != result && (len(issues) > 0 || w.Summary != "") {
			n.announce(now, w.ID, w.Title+"："+result)
			w.Unread = true
		}
		w.Summary = result
	}
	if n == nil {
		return nil
	}
	return s.commit(n)
}
func Start(s *Service) error {
	if s == nil {
		return errors.New("管家服务未初始化")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shutdown != nil {
		return nil
	}
	s.shutdown = make(chan struct{})
	s.done = make(chan struct{})
	go func(stop, done chan struct{}) {
		defer close(done)
		tick := time.NewTicker(30 * time.Second)
		defer tick.Stop()
		for {
			if err := s.sweep(); err != nil && s.deps.Warn != nil {
				s.deps.Warn("管家本地跟进无法更新，请检查账本")
			}
			select {
			case <-stop:
				return
			case <-tick.C:
			}
		}
	}(s.shutdown, s.done)
	return nil
}
func Stop(s *Service) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.shutdown == nil {
		s.mu.Unlock()
		return
	}
	close(s.shutdown)
	done := s.done
	s.shutdown = nil
	for id := range s.active {
		s.drop(id)
	}
	s.mu.Unlock()
	<-done
}
