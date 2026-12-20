package windowreg

import (
	"sync"
	"testing"
	"time"
)

func TestMemoCloseVetoTimeoutAndFreshRetry(t *testing.T) {
	var gate MemoCloseGate
	first, _ := gate.Begin([]string{"main", "memo"}, "", true)
	if _, ok := gate.Begin([]string{"main"}, "", true); ok {
		t.Fatal("parallel review began")
	}
	if gate.Vote("outsider", first.ID, true) {
		t.Fatal("wrong window voted")
	}
	if !gate.Vote("main", first.ID, true) || gate.Vote("main", first.ID, true) {
		t.Fatal("duplicate or missing vote")
	}
	if gate.wait(first, time.Millisecond) {
		t.Fatal("silence allowed window teardown")
	}
	gate.End(first, false)
	retry, _ := gate.Begin([]string{"main", "memo"}, "", true)
	if gate.Vote("memo", first.ID, true) {
		t.Fatal("late vote from timed out generation counted")
	}
	if !gate.Vote("main", retry.ID, true) || !gate.Vote("memo", retry.ID, false) || gate.wait(retry, time.Second) {
		t.Fatal("explicit failed write must veto across all windows")
	}
	gate.End(retry, true)
	if _, ok := gate.ClaimDiscard(retry.ID, "memo"); ok {
		t.Fatal("no app-wide discard permission")
	}
	done, _ := gate.Begin([]string{"main", "memo"}, "", true)
	var wg sync.WaitGroup
	for _, name := range []string{"main", "memo"} {
		wg.Add(1)
		go func() { defer wg.Done(); gate.Vote(name, done.ID, true) }()
	}
	wg.Wait()
	if !gate.wait(done, time.Second) {
		t.Fatal("all verified writes did not allow exit")
	}
	gate.End(done, false)
}

func TestMemoCloseDiscardIsSingleOwnerSingleUseAndNotFromTimeout(t *testing.T) {
	var gate MemoCloseGate
	r, _ := gate.Begin([]string{"memo"}, "memo", false)
	if gate.wait(r, time.Millisecond) {
		t.Fatal("no reply allowed close")
	}
	gate.End(r, true)
	if _, ok := gate.ClaimDiscard(r.ID, "memo"); ok {
		t.Fatal("timeout granted discard")
	}
	r, _ = gate.Begin([]string{"memo"}, "memo", false)
	gate.Vote("memo", r.ID, false)
	gate.End(r, true)
	if _, ok := gate.ClaimDiscard(r.ID, "other"); ok {
		t.Fatal("wrong owner")
	}
	claim, ok := gate.ClaimDiscard(r.ID, "memo")
	if !ok {
		t.Fatal("missing discard claim")
	}
	if _, ok := gate.ClaimDiscard(r.ID, "memo"); ok {
		t.Fatal("replayed grant")
	}
	if _, ok := gate.Begin(nil, "", true); ok {
		t.Fatal("new close slipped in before the native hook")
	}
	if pending, valid := gate.DiscardForClose("memo", true); !pending || valid {
		t.Fatal("changed scope now permitted")
	}
	if pending, valid := gate.DiscardForClose("memo", false); !pending || !valid {
		t.Fatal("own scope not recognized")
	}
	if pending, _ := gate.DiscardForClose("other", false); pending {
		t.Fatal("wrong native owner")
	}
	gate.End(claim, false)
	if _, ok := gate.ClaimDiscard(r.ID, "memo"); ok {
		t.Fatal("used grant became available again")
	}

}

func TestMemoCloseAsyncDiscardDeliveryAndExpiry(t *testing.T) {
	var gate MemoCloseGate
	r, _ := gate.Begin([]string{"memo"}, "memo", false)
	gate.Vote("memo", r.ID, false)
	gate.End(r, true)
	claim, ok := gate.ClaimDiscard(r.ID, "memo")
	if !ok || !gate.Active() {
		t.Fatal("must stay reserved after the launcher returns")
	}
	if hit, allowed := gate.UseDiscardInHook("other", false); hit != nil || allowed {
		t.Fatal("unrelated native hook stole grant")
	}
	if hit, allowed := gate.UseDiscardInHook("memo", false); hit != claim || !allowed {
		t.Fatal("later correct hook denied")
	}
	if hit, _ := gate.UseDiscardInHook("memo", false); hit != nil {
		t.Fatal("second native hook reused grant")
	}
	gate.expireUnconsumedDiscard(claim)
	if !gate.Active() {
		t.Fatal("expiry stole a claim already being committed")
	}
	gate.End(claim, false)
	r, _ = gate.Begin([]string{"memo"}, "memo", false)
	gate.Vote("memo", r.ID, false)
	gate.End(r, true)
	claim, _ = gate.ClaimDiscard(r.ID, "memo")
	gate.expireUnconsumedDiscard(claim)
	if hit, _ := gate.UseDiscardInHook("memo", false); hit != nil || gate.Active() {
		t.Fatal("expired grant could close")
	}
}

func TestMemoCloseDoesNotAdmitUnreviewedWriter(t *testing.T) {
	var gate MemoCloseGate
	picked := 0
	register := func() { picked++ }
	if !gate.AdmitWriter(register) {
		t.Fatal("idle refuses writer")
	}
	r, _ := gate.Begin(nil, "", true)
	if gate.AdmitWriter(register) {
		t.Fatal("writer registered outside close review")
	}
	if !gate.wait(r, time.Second) {
		t.Fatal("empty review should complete")
	}
	if gate.AdmitWriter(register) {
		t.Fatal("writer slipped in between approval and teardown")
	}
	gate.End(r, false)
	if !gate.AdmitWriter(register) || picked != 2 {
		t.Fatal("registration not restored", picked)
	}
}
