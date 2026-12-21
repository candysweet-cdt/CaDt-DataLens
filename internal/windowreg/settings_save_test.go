package windowreg

import (
	"testing"
	"time"
)

func TestSettingsSaveGateRequiresCurrentOwnerAndFreshVote(t *testing.T) {
	var g SettingsSaveGate[*int]
	a, b := new(int), new(int)
	one, ok := g.Begin(a)
	if !ok || !g.Active() {
		t.Fatal("failed to reserve settings review")
	}
	if _, ok := g.Begin(b); ok {
		t.Fatal("accepted concurrent settings review")
	}
	if g.Vote(b, one.ID, true) || g.Vote(a, "other", true) {
		t.Fatal("accepted wrong owner or stale id")
	}
	if g.wait(one, time.Microsecond) {
		t.Fatal("silence authorized exit")
	}
	if g.Failed(one) {
		t.Fatal("timeout was reported as explicit failure")
	}
	g.End(one)
	two, ok := g.Begin(a)
	if !ok || g.Vote(a, one.ID, true) {
		t.Fatal("old vote authorized retry")
	}
	if !g.Vote(a, two.ID, false) || g.Vote(a, two.ID, true) || g.wait(two, 0) {
		t.Fatal("failed or duplicate vote authorized exit")
	}
	if !g.Failed(two) {
		t.Fatal("explicit failure vote was not visible")
	}
	g.End(two)
	three, ok := g.Begin(a)
	if !ok || !g.Vote(a, three.ID, true) || !g.wait(three, 0) || g.Failed(three) {
		t.Fatal("real saved retry did not close")
	}
	g.End(three)
	zero, ok := g.Begin(nil)
	if !ok || !g.wait(zero, 0) || !g.Active() {
		t.Fatal("no-settings path must reserve without waiting")
	}
	g.End(zero)
	if g.Active() {
		t.Fatal("dangling settings gate")
	}
}

func TestSettingsSaveGateMultiOwnerTicketInstanceAndFailureClassification(t *testing.T) {
	var g SettingsSaveGate[*int]
	mainOwner, floatOwner, outsider := new(int), new(int), new(int)
	empty, ok := g.BeginOwners(nil)
	if !ok || !g.wait(empty, 0) {
		t.Fatal("empty roster must not wait")
	}
	g.End(empty)

	first, ok := g.BeginOwners([]*int{mainOwner, floatOwner, mainOwner})
	if !ok {
		t.Fatal("could not begin multi-owner review")
	}
	if len(g.Owners(first)) != 2 {
		t.Fatalf("duplicate owner was not folded: %d", len(g.Owners(first)))
	}
	if g.Vote(outsider, first.ID, true) || g.Vote(mainOwner, "stale", true) {
		t.Fatal("outsider or stale ticket authorized a vote")
	}
	if !g.Vote(mainOwner, first.ID, true) {
		t.Fatal("first real owner vote rejected")
	}
	if g.Vote(mainOwner, first.ID, true) || g.Vote(mainOwner, first.ID, false) {
		t.Fatal("duplicate owner vote accepted")
	}
	if g.wait(first, 0) {
		t.Fatal("partial saved vote authorized exit before second owner")
	}
	if pending := g.PendingOwners(first); !pending[floatOwner] || pending[mainOwner] {
		t.Fatalf("unanswered owner not tracked: %+v", pending)
	}
	if !g.Vote(floatOwner, first.ID, true) || !g.wait(first, 0) {
		t.Fatal("all saved owners did not allow exit")
	}
	if g.Failed(first) {
		t.Fatal("successful multi-owner review marked failed")
	}
	g.End(first)

	second, ok := g.BeginOwners([]*int{mainOwner, floatOwner})
	if !ok {
		t.Fatal("could not retry multi-owner review")
	}
	if g.Vote(mainOwner, first.ID, true) {
		t.Fatal("previous round vote authorized new round")
	}
	if !g.Vote(floatOwner, second.ID, false) {
		t.Fatal("explicit failure vote rejected")
	}
	owner, failed := g.FailedOwner(second)
	if !failed || owner != floatOwner {
		t.Fatalf("failed owner misclassified: %v %v", owner, failed)
	}
	if g.Vote(mainOwner, second.ID, true) || g.wait(second, 0) {
		t.Fatal("late vote or failed round allowed exit")
	}
	g.End(second)

	third, ok := g.BeginOwners([]*int{mainOwner, floatOwner})
	if !ok {
		t.Fatal("could not start timeout round")
	}
	if !g.Vote(mainOwner, third.ID, true) {
		t.Fatal("saved vote rejected")
	}
	if g.wait(third, time.Microsecond) {
		t.Fatal("timeout authorized exit with unanswered owner")
	}
	if g.Failed(third) {
		t.Fatal("timeout was reported as explicit failed vote")
	}
	if pending := g.PendingOwners(third); !pending[floatOwner] || pending[mainOwner] {
		t.Fatalf("timeout did not identify unanswered owner: %+v", pending)
	}
	g.End(third)
	if g.Active() {
		t.Fatal("multi-owner gate leaked")
	}
}

func TestStateSettingsLedgerRejectsStaleGenerationAfterReload(t *testing.T) {
	st := &State[*int]{spec: Spec{Name: "main", Mode: ModeMain}}
	if !st.SetSettingsLedger("page-2", 3, true) {
		t.Fatal("initial generation rejected")
	}
	if st.SetSettingsLedger("page-1", 9, true) || st.SetSettingsLedger("page-1", 0, false) {
		t.Fatal("older page generation overwrote newer one")
	}
	if l := st.SettingsLedger(); l.Generation != "page-2" || l.Revision != 3 || !l.Present {
		t.Fatalf("newer ledger was clobbered: %+v", l)
	}
	if !st.SetSettingsLedger("page-3", 0, false) {
		t.Fatal("newer generation rejected")
	}
	if st.SetSettingsLedger("page-2", 1, true) {
		t.Fatal("past generation accepted after another reload")
	}
	if l := st.SettingsLedger(); l.Generation != "page-3" || l.Revision != 0 || l.Present {
		t.Fatalf("unexpected ledger after second reload: %+v", l)
	}
}

func TestStateSettingsLedgerGenerationRevisionAndPresence(t *testing.T) {
	st := &State[*int]{spec: Spec{Name: "main", Mode: ModeMain}}
	if l := st.SettingsLedger(); l.Present || l.Generation != "" || l.Revision != 0 {
		t.Fatalf("unexpected initial ledger: %+v", l)
	}
	if st.SetSettingsLedger("", 0, true) {
		t.Fatal("empty generation accepted")
	}
	if !st.SetSettingsLedger("page-1", 1, true) || !st.SetSettingsLedger("page-1", 1, true) {
		t.Fatal("valid or idempotent ledger report rejected")
	}
	if st.SetSettingsLedger("page-1", 2, false) != true {
		t.Fatal("newer revision rejected")
	}
	if st.SetSettingsLedger("page-1", 1, true) {
		t.Fatal("stale revision accepted")
	}
	if st.SetSettingsLedger("page-1", 2, true) {
		t.Fatal("presence flip without revision bump accepted")
	}
	if !st.SetSettingsLedger("page-2", 0, true) {
		t.Fatal("new page generation did not reset revision")
	}
	if l := st.SettingsLedger(); l.Generation != "page-2" || l.Revision != 0 || !l.Present {
		t.Fatalf("unexpected ledger after swap: %+v", l)
	}
}
