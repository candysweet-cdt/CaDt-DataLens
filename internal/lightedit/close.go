package lightedit

// A close request runs outside the native closing hook. Every affected editor
// freezes and confirms first. No draft is discarded while a sibling can veto.
import (
	"crypto/rand"
	"encoding/hex"
	"time"
)

type lightVote struct {
	view       View
	slot       *lightSlot
	token      string
	generation int
}

// If true the original close must be cancelled. A successful coordinated
// request reissues the native close with ForceClosed only after all votes.
func (a Host) ReviewClose(target View, all bool) bool {
	if a.Exiting() {
		return false
	}
	host := a.Windows
	host.Lock()
	if host.closing {
		host.Unlock()
		return true
	}
	var votes []lightVote
	for name, slot := range host.slots {
		if !all && target != nil && name != target.Name() && slot.owner != target.Name() {
			continue
		}
		st := a.Get(name)
		if st == nil {
			host.Unlock()
			return true
		}
		if !st.ForceClosed() {
			votes = append(votes, lightVote{view: st, slot: slot})
		}
	}
	if len(votes) == 0 {
		host.Unlock()
		return false
	}
	host.closing = true
	host.Unlock()
	go a.runLightClose(target, all, votes)
	return true
}

func (a Host) runLightClose(target View, all bool, votes []lightVote) {
	defer func() { a.Windows.Lock(); a.Windows.closing = false; a.Windows.Unlock() }()
	ok := false
	defer func() {
		if ok {
			return
		}
		for _, v := range votes {
			if v.token == "" {
				continue
			}
			v.slot.mu.Lock()
			if v.slot.request == v.token {
				v.slot.accepted = false
				v.slot.ack = nil
				v.slot.request = ""
			}
			v.slot.mu.Unlock()
			a.Emit(v.view, "light-close-cancel", v.token)
		}
	}()
	for i := range votes {
		v := &votes[i]
		s := v.slot
		s.mu.Lock()
		if s.session.Version == "" && !s.session.Dirty {
			// No editor was ever mounted. Closing cannot discard any input.
			s.accepted = true
			v.token = "unmounted"
			s.request = v.token
			v.generation = s.session.Generation
			s.mu.Unlock()
			continue
		}
		b := [16]byte{}
		rand.Read(b[:])
		v.token = hex.EncodeToString(b[:])
		v.generation = s.session.Generation
		ack := make(chan bool, 1)
		s.ack = ack
		s.request = v.token
		dirty := s.session.Dirty
		s.mu.Unlock()
		if dirty {
			a.Activate(v.view)
		}
		a.Emit(v.view, "light-close-request", v.token)
		select {
		case accepted := <-ack:
			if !accepted {
				return
			}
		case <-time.After(90 * time.Second):
			a.Warn("轻量窗口 %s 关闭未收到确认，已取消", v.view.Name())
			a.Activate(v.view)
			return
		}
	}
	for _, v := range votes {
		v.slot.mu.Lock()
		valid := v.slot.accepted && v.slot.session.Generation == v.generation && v.slot.request == v.token
		v.slot.mu.Unlock()
		if !valid || a.Get(v.view.Name()) != v.view {
			return
		}
	}
	if target != nil && a.Get(target.Name()) != target {
		return
	}
	if a.BeforeCommitClose != nil {
		release, valid := a.BeforeCommitClose(target, all)
		if !valid {
			return
		}
		defer release()
	}
	ok = true
	for _, v := range votes {
		v.slot.mu.Lock()
		s := v.slot.session
		// Only explicit discard is approved while Dirty. A clean recovered
		// draft that was never reviewed must be preserved.
		if s.Dirty {
			if err := RemoveDraft(s.Dir, s.Owner, s.Path); err != nil {
				a.Warn("轻量窗口 %s 草稿清理失败，已保留", v.view.Name())
			}
		}
		v.view.MarkForceClose()
		v.view.SetDirty(false)
		v.slot.mu.Unlock()
	}
	if target == nil {
		a.Quit()
		return
	}
	for _, v := range votes {
		if v.view != target {
			a.Close(v.view)
		}
	}
	target.MarkForceClose()
	a.Close(target)
}
