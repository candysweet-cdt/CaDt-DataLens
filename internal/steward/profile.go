package steward

import (
	"context"
	"path/filepath"
)

// ClaimProfile is a host hook, not a Wails binding. Neither the model nor a caller
// supplying an arbitrary tab ID can turn a normal browser into a steward profile.
func ClaimProfile(s *Service, ctx context.Context, tab, key string) string {
	if s == nil || s.deps.Owner == nil || tab == "" {
		return ""
	}
	owner := s.deps.Owner(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, l := range s.leases {
		if owner == "" || l.Owner != owner || l.Profile != key || l.Tab != "" || l.State != "opening" {
			continue
		}
		l.Tab = tab
		s.leases[id] = l
		return filepath.Join(s.deps.Root(), "steward", "profiles", l.Profile)
	}
	return ""
}

// DropProfile follows the host close event, including closing the containing window.
func DropProfile(s *Service, tab, key string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, l := range s.leases {
		if l.Tab == tab && l.Profile == key {
			delete(s.leases, id)
			if f := s.active[l.TaskID]; f != nil && l.QuestionID != "" {
				s.failTree(f.Root, "接管网页已关闭；未自动重开，请核实结果")
			}
		}
	}
}
