package autostart

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

type mem struct {
	cmd      string
	disabled bool
	err      error
	writes   int
}

func (m *mem) read() (string, error) { return m.cmd, nil }
func (m *mem) write(v string) error {
	if m.err != nil {
		return m.err
	}
	m.cmd = v
	m.writes++
	return nil
}
func (m *mem) blocked() (bool, error) { return m.disabled, nil }
func fixture(t *testing.T) (*Service, *mem, *bool, string) {
	t.Helper()
	b := false
	p := filepath.Join(t.TempDir(), "space in path", "数据透镜.exe")
	m := new(mem)
	s := New(func() bool { return b }, func(v bool) error { b = v; return nil })
	s.exe = func() (string, error) { return p, nil }
	s.store = m
	return s, m, &b, p
}
func TestUserOptIn(t *testing.T) {
	s, m, b, p := fixture(t)
	x, e := s.GetAutoStartState()
	if e != nil || x.Enabled || x.Registered || !x.Supported || m.writes != 0 {
		t.Fatal(x, e)
	}
	x, e = s.SetAutoStart(true)
	if e != nil || !x.Enabled || !x.Registered || x.Path != p || m.cmd != "\""+p+"\" --tray" || !*b {
		t.Fatal(x, e, m.cmd)
	}
	m.disabled = true
	x, e = s.SetAutoStart(true)
	if e != nil || !x.Blocked {
		t.Fatal(x, e)
	}
	x, e = s.SetAutoStart(false)
	if e != nil || x.Enabled || x.Registered || *b || !m.disabled {
		t.Fatal(x, e)
	}
}
func TestRollback(t *testing.T) {
	s, m, _, _ := fixture(t)
	boom := errors.New("write")
	s.save = func(bool) error { return boom }
	if _, e := s.SetAutoStart(true); !errors.Is(e, boom) || m.cmd != "" {
		t.Fatal(e, m.cmd)
	}
	m.err = boom
	if _, e := s.SetAutoStart(true); !errors.Is(e, boom) || m.cmd != "" {
		t.Fatal(e, m.cmd)
	}
}
func TestRepairOnlyRemovedExecutable(t *testing.T) {
	s, m, b, p := fixture(t)
	*b = true
	if e := Reconcile(s); e != nil || m.writes != 0 {
		t.Fatal("removed startup item recreated", e)
	}
	old := filepath.Join(t.TempDir(), "old.exe")
	cmd, e := command(old)
	if e != nil {
		t.Fatal(e)
	}
	m.cmd = cmd
	m.disabled = true
	if e := Reconcile(s); e != nil || m.writes != 0 {
		t.Fatal("blocked modified", e)
	}
	m.disabled = false
	if err := os.WriteFile(old, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if e := Reconcile(s); e != nil || m.writes != 0 {
		t.Fatal("live portable copy modified", e)
	}
	if err := os.Remove(old); err != nil {
		t.Fatal(err)
	}
	if e := Reconcile(s); e != nil || target(m.cmd) != p || m.writes != 1 {
		t.Fatal(e, m.cmd)
	}
	if e := Reconcile(s); e != nil || m.writes != 1 {
		t.Fatal("unexpected repeat", e)
	}
	m.cmd = "custom.exe --anything"
	if e := Reconcile(s); e != nil || m.writes != 1 {
		t.Fatal("unknown format", e)
	}
}
func TestUnsupportedAndSerialized(t *testing.T) {
	s, m, b, _ := fixture(t)
	var wg sync.WaitGroup
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if _, e := s.SetAutoStart(i%2 == 0); e != nil {
				t.Error(e)
			}
		}(i)
	}
	wg.Wait()
	if (m.cmd != "") != *b {
		t.Fatal("partial setting")
	}
	s.store = nil
	if x, e := s.GetAutoStartState(); e != nil || x.Supported {
		t.Fatal(x, e)
	}
	if _, e := s.SetAutoStart(true); e == nil {
		t.Fatal("unsupported should reject")
	}
}

func TestOSApprovalIsReadOnlyAndConservative(t *testing.T) {
	for _, tc := range []struct {
		n       int
		tag     byte
		blocked bool
	}{{0, 0, true}, {1, 2, true}, {12, 2, false}, {12, 3, true}, {12, 6, false}, {12, 7, true}, {12, 0xff, true}} {
		raw := make([]byte, tc.n)
		if tc.n > 0 {
			raw[0] = tc.tag
		}
		if got := approvalBlocked(raw); got != tc.blocked {
			t.Fatalf("%v approval=%t", tc, got)
		}
	}
}
