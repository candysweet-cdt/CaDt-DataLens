// Package autostart manages explicit per-user login launch of this GUI only.
package autostart

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Treat malformed or unrecognized OS approval data conservatively.
func approvalBlocked(raw []byte) bool {
	return len(raw) != 12 || (raw[0] != 0x02 && raw[0] != 0x06)
}

type State struct {
	Supported  bool   `json:"supported"`
	Enabled    bool   `json:"enabled"`
	Registered bool   `json:"registered"`
	Blocked    bool   `json:"blocked"`
	Path       string `json:"path"`
}
type entryStore interface {
	read() (string, error)
	write(string) error
	blocked() (bool, error)
}
type Service struct {
	mu      sync.Mutex
	store   entryStore
	enabled func() bool
	save    func(bool) error
	exe     func() (string, error)
	stat    func(string) (os.FileInfo, error)
}

func New(enabled func() bool, save func(bool) error) *Service {
	return &Service{store: nativeStore(), enabled: enabled, save: save, exe: os.Executable, stat: os.Stat}
}
func command(p string) (string, error) {
	if !filepath.IsAbs(p) || strings.ContainsAny(p, "\x00\r\n\"") {
		return "", errors.New("invalid application path")
	}
	return "\"" + p + "\" --tray", nil
}
func target(cmd string) string {
	const tail = "\" --tray"
	if len(cmd) <= len(tail)+1 || cmd[0] != '"' || !strings.HasSuffix(cmd, tail) {
		return ""
	}
	p := cmd[1 : len(cmd)-len(tail)]
	if valid, err := command(p); err != nil || valid != cmd {
		return ""
	}
	return p
}
func (s *Service) state() (State, error) {
	if s.store == nil {
		return State{}, nil
	}
	out := State{Supported: true, Enabled: s.enabled()}
	cmd, err := s.store.read()
	if err != nil {
		return out, err
	}
	out.Path = target(cmd)
	out.Registered = out.Path != ""
	out.Blocked, err = s.store.blocked()
	return out, err
}

// GetAutoStartState reads the operating system only on demand.
func (s *Service) GetAutoStartState() (State, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state()
}

// SetAutoStart is called only by an explicit user's settings action.
func (s *Service) SetAutoStart(on bool) (State, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.store == nil {
		return State{}, errors.New("autostart is not supported on this platform")
	}
	old, e := s.store.read()
	if e != nil {
		return State{}, e
	}
	next := ""
	if on {
		p, e := s.exe()
		if e != nil {
			return State{}, e
		}
		next, e = command(p)
		if e != nil {
			return State{}, e
		}
	}
	if old != next {
		if e = s.store.write(next); e != nil {
			return State{}, e
		}
	}
	if e = s.save(on); e != nil {
		if old != next {
			if undo := s.store.write(old); undo != nil {
				return State{}, fmt.Errorf("save: %w; rollback: %v", e, undo)
			}
		}
		return State{}, e
	}
	return s.state()
}

// Reconcile only repairs an explicitly registered obsolete binary location.
// Removing or disabling startup externally is respected and never reverted.
func Reconcile(s *Service) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.store == nil || !s.enabled() {
		return nil
	}
	cmd, e := s.store.read()
	if e != nil {
		return e
	}
	p := target(cmd)
	if p == "" {
		return nil
	}
	blocked, e := s.store.blocked()
	if e != nil || blocked {
		return e
	}
	here, e := s.exe()
	if e != nil {
		return e
	}
	if strings.EqualFold(filepath.Clean(p), filepath.Clean(here)) {
		return nil
	}
	if _, e = s.stat(p); !errors.Is(e, os.ErrNotExist) {
		return e
	}
	next, e := command(here)
	if e != nil {
		return e
	}
	return s.store.write(next)
}
