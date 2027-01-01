package turnreview

import (
	"errors"
	"testing"
	"time"
)

func TestEvidenceSeparatesCreationAndObservedOverwrite(t *testing.T) {
	s, _ := clockStore(t)
	p := Policy{}
	pub(t, s, "w", "s", "created", 1, p, created("a", "created\n"))
	read(t, s, "w", "s", "created", "ready")
	r := pub(t, s, "w", "s", "edit", 2, p, mod("o", "user's dirty version", "observed after"))
	if r.Status != "partial" || r.History || len(r.Records) != 1 || r.Records[0].Evidence != "observed" {
		t.Fatal(r.Status)
	}
	read(t, s, "w", "s", "created", "superseded")
	if got := read(t, s, "w", "s", "edit", "partial"); got.Records[0].Before != "user's dirty version" {
		t.Fatal("lost before bytes")
	}
	for n, r := range []Record{func() Record { r := created("l", "x"); r.Evidence = ""; return r }(), func() Record { r := mod("o", "user", "change"); r.Evidence = "created"; return r }()} {
		if v := pub(t, s, "w", "s", []string{"legacy", "wrong-kind"}[n], int64(3+n), Policy{History: true}, r); v.Status != "metadata" {
			t.Fatal(v.Status)
		}
	}
	add, edit := created("c", "first\n"), mod("m", "first\n", "edited\n")
	add.AfterVersion = edit.BeforeVersion
	r = pub(t, s, "w", "s", "creation-and-edit", 5, Policy{History: true}, add, edit)
	if r.Status != "partial" || r.Records[1].Evidence != "observed" || r.Records[1].Before != "first\n" || !r.History {
		t.Fatalf("%+v", r)
	}
	read(t, s, "w", "s", "edit", "partial")
}
func TestDurableIntentHasNoRecoveryPrivilege(t *testing.T) {
	s, now := clockStore(t)
	g := now.UnixMicro()
	if e := s.Pending("w", "s", "A", g); e != nil {
		t.Fatal(e)
	}
	if e := s.Pending("w", "s", "A", g); e != nil {
		t.Fatal(e)
	}
	other := New(s.root)
	other.now = s.now
	r := read(t, other, "w", "s", "A", "uncertain")
	if len(r.Records) != 0 {
		t.Fatal("intent leaked body")
	}
	if e := other.Pending("w", "s", "A", g); !errors.Is(e, ErrClosed) {
		t.Fatal("stolen intent", e)
	}
	if v, e := other.Publish("w", "s", "A", g, []Record{created("c", "new")}, Policy{}); !errors.Is(e, ErrClosed) || v.Status != "uncertain" {
		t.Fatal(v, e)
	}
	if v, e := s.Publish("w", "s", "A", g, []Record{created("c", "real")}, Policy{}); e != nil || v.Status != "ready" {
		t.Fatal(v, e)
	}
	if v, e := other.Publish("w", "s", "never-begun", g+1, []Record{created("c", "no")}, Policy{}); !errors.Is(e, ErrClosed) || len(v.Records) != 0 {
		t.Fatal(v, e)
	}
}
func TestClearFenceUnseenOrOutstandingEvenAcrossClockRollback(t *testing.T) {
	for _, all := range []bool{false, true} {
		s, now := clockStore(t)
		other := New(s.root)
		other.now = s.now
		g := now.UnixMicro()
		pending, e := s.Barrier("w", "s")
		if e != nil {
			t.Fatal(e)
		}
		unseen, e := s.Barrier("w", "neverused")
		if e != nil {
			t.Fatal(e)
		}
		if e = s.Pending("w", "s", "pending", g, pending); e != nil {
			t.Fatal(e)
		}
		if all {
			if e = other.ClearAll(); e != nil {
				t.Fatal(e)
			}
		} else {
			if e = other.ClearSession("w", "s"); e != nil {
				t.Fatal(e)
			}
			if e = other.ClearSession("w", "neverused"); e != nil {
				t.Fatal(e)
			}
		}
		r, e := s.Publish("w", "s", "pending", g, []Record{created("a", "stale")}, Policy{})
		if e != nil || r.Status != "cleared" {
			t.Fatal(r, e)
		}
		if e = s.Pending("w", "neverused", "late", g+99999, unseen); !errors.Is(e, ErrClosed) {
			t.Fatal("stale begin with greater timestamp", e)
		}
		*now = now.Add(-time.Hour)
		if e = s.Pending("w", "neverused", "clock", now.UnixMicro(), unseen); !errors.Is(e, ErrClosed) {
			t.Fatal("rollback", e)
		}
		fresh, e := s.Barrier("w", "neverused")
		if e != nil || fresh == unseen {
			t.Fatal("epoch was not advanced", e)
		}
		if e = s.Pending("w", "neverused", "fresh", now.UnixMicro(), fresh); e != nil {
			t.Fatal("fresh epoch independent of wall-clock", e)
		}
	}
}
func TestExplicitSettingsWinOverOldTickets(t *testing.T) {
	s, _ := clockStore(t)
	old := Policy{History: true, Days: 365, MaxTurns: 500}
	// 旧轮次仍能保留最新一份修改，但不得把用户已关闭的多轮历史重新打开。
	if e := s.Pending("w", "s", "1", 1); e != nil {
		t.Fatal(e)
	}
	other := New(s.root)
	other.now = s.now
	if e := other.Configure("w", "s", Policy{Days: 1}); e != nil {
		t.Fatal(e)
	}
	r, e := s.Publish("w", "s", "1", 1, []Record{mod("a", "user text", "observed")}, old)
	if e != nil || r.Status != "partial" || r.History {
		t.Fatal(r, e)
	}
	pub(t, s, "w", "s", "2", 2, old, created("o", "a"))
	pub(t, s, "w", "s", "3", 3, old, created("o", "b"))
	read(t, s, "w", "s", "2", "superseded")
}
