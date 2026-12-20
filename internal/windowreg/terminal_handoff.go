package windowreg

import "fmt"

// ReserveTerminal atomically elects one native creator per PTY. Don't hold this
// lock across Wails construction, IPC or rendering. Never reuse the window name:
// a queued event from a destroyed WebView cannot match the next incarnation.
func (r *Registry[W]) ReserveTerminal(id, origin string) (*State[W], bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, s := range r.states {
		if s.spec.Mode == ModeTerminal && s.spec.TermID == id {
			return s, false
		}
	}
	r.seq++
	spec := Spec{Name: fmt.Sprintf("term-%d", r.seq), Mode: ModeTerminal, TermID: id, Origin: origin}
	s := &State[W]{spec: spec}
	r.states[spec.Name] = s
	return s, true
}

// WithTerminalReceiver serializes the ownership write with election/removal.
// commit only performs the in-memory eventowner lookup-table assignment.
func (r *Registry[W]) WithTerminalReceiver(name, id string, same func(W) bool, commit func()) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	self := r.states[name]
	if self == nil || !same(self.Window()) {
		return false
	}
	if self.spec.Mode == ModeTerminal && self.spec.TermID != id {
		return false
	}
	for _, s := range r.states {
		if s.spec.Mode == ModeTerminal && s.spec.TermID == id && s != self {
			return false
		}
	}
	commit()
	return true
}
