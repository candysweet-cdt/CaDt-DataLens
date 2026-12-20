package turnreview

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestHistoryInitialHundredIsPerSession(t *testing.T) {
	s, _ := clockStore(t)
	p := Policy{History: true}
	pub(t, s, "wk", "other", "1", 1, p, created("o", "new"))
	for n := 1; n <= 101; n++ {
		pub(t, s, "wk", "main", fmt.Sprint(n), int64(n), p, created("o", fmt.Sprint(n)))
	}
	read(t, s, "wk", "other", "1", "ready")
	read(t, s, "wk", "main", "1", "superseded")
	read(t, s, "wk", "main", "2", "ready")
	read(t, s, "wk", "main", "101", "ready")
	if e := s.Configure("wk", "main", Policy{}); e != nil {
		t.Fatal(e)
	}
	read(t, s, "wk", "main", "101", "ready")
	read(t, s, "wk", "main", "100", "superseded")
}
func TestUniversalQuotaDoesNotDeleteCurrentOnRefusal(t *testing.T) {
	s, _ := clockStore(t)
	p := Policy{History: true}
	pub(t, s, "wk", "a", "1", 1, p, created("o", "one"))
	pub(t, s, "wk", "a", "2", 2, p, created("o", "two"))
	l, i, e := s.open()
	if e != nil {
		t.Fatal(e)
	}
	_, g := i.sizes("")
	l.Release()
	s.globalLimit = g + 8
	if r := pub(t, s, "wk", "b", "1", 1, p, created("o", "one")); r.Status != "ready" {
		t.Fatal(r.Status)
	}
	read(t, s, "wk", "a", "1", "quota")
	read(t, s, "wk", "a", "2", "ready")
	if r := pub(t, s, "wk", "c", "1", 1, p, created("o", strings.Repeat("T", 5000))); r.Status != "quota" {
		t.Fatal(r.Status)
	}
	read(t, s, "wk", "b", "1", "ready")
	read(t, s, "wk", "a", "2", "ready")
}
func TestExpiryAnchorAndPathAliases(t *testing.T) {
	s, now := clockStore(t)
	p := Policy{History: true, Days: 7}
	pub(t, s, "wk", "main", "1", 1, p, created("o", "b"))
	*now = now.Add(48 * time.Hour)
	if e := s.Configure("wk", "main", Policy{History: true, Days: 2}); e != nil {
		t.Fatal(e)
	}
	read(t, s, "wk", "main", "1", "expired")
	a, b := mod("a", "X", "Y"), mod("b", "Y", "X")
	b.RelPath = "SRC/note.ts"
	if v := pub(t, s, "wk", "main", "mixed", 2, p, a, b); v.Status != "metadata" {
		t.Fatal("alias ambiguity promoted")
	}
}
