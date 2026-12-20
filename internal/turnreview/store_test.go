package turnreview

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func mod(id, b, a string) Record {
	return Record{OpID: id, RelPath: "src/note.ts", Kind: "modify", Evidence: "observed", Before: b, After: a, BeforeExists: true, AfterExists: true, BeforeVersion: key(b), AfterVersion: key(a)}
}
func created(id, a string) Record {
	return Record{OpID: id, RelPath: "src/note.ts", Kind: "create", Evidence: "created", BeforeExists: false, AfterExists: true, After: a, AfterVersion: key(a)}
}
func pub(t *testing.T, s *Store, scope, session, turn string, gen int64, p Policy, rs ...Record) Review {
	t.Helper()
	bar, be := s.Barrier(scope, session)
	if be != nil && !errors.Is(be, ErrClosed) {
		t.Fatal(be)
	}
	if err := s.Pending(scope, session, turn, gen, bar); err != nil && !errors.Is(err, ErrClosed) {
		t.Fatal(err)
	}
	r, e := s.Publish(scope, session, turn, gen, rs, p)
	if e != nil {
		t.Fatal(e)
	}
	return r
}
func read(t *testing.T, s *Store, scope, sid, turn, status string) Review {
	t.Helper()
	r, e := s.Read(scope, sid, turn)
	if e != nil || r.Status != status {
		t.Fatalf("read %s: status=%q err=%v, want %s", turn, r.Status, e, status)
	}
	return r
}
func clockStore(t *testing.T) (*Store, *time.Time) {
	t.Helper()
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	s := New(t.TempDir())
	s.now = func() time.Time { return now }
	return s, &now
}

func TestLatestDurableScopeNetZeroAndLateSeal(t *testing.T) {
	s, now := clockStore(t)
	p := Policy{}
	const w = "work"
	const sid = "session"
	first := pub(t, s, w, sid, "A", 1, p, created("1", "AI change\n"))
	if first.Status != "ready" {
		t.Fatal(first.Status)
	}
	if r := pub(t, s, w, sid, "B", 2, p); r.Status != "metadata" {
		t.Fatal(r)
	}
	if r := pub(t, s, w, sid, "net", 3, p, mod("3a", "x", "y"), mod("3b", "y", "x")); r.Status != "metadata" {
		t.Fatal(r)
	}
	if r := pub(t, s, w, sid, "external", 4, p, mod("4a", "x", "y"), mod("4b", "user touched", "z")); r.Status != "metadata" {
		t.Fatal(r)
	}
	s2 := New(s.root)
	s2.now = func() time.Time { return *now }
	r := read(t, s2, w, sid, "A", "ready")
	if r.Records[0].BeforeExists || r.Records[0].After != "AI change\n" {
		t.Fatal("lost preexisting bytes")
	}
	read(t, s2, "other", sid, "A", "missing")
	read(t, s2, w, "other", "A", "missing")
	pub(t, s, w, sid, "C", 10, p, created("10", "last"))
	read(t, s, w, sid, "A", "superseded")
	if r := pub(t, s2, w, sid, "late", 7, p, created("late", "two")); r.Status != "superseded" {
		t.Fatal(r.Status)
	}
	read(t, s2, w, sid, "C", "ready")
	// Identical retries are idempotent but reusing an op/turn for different bytes is not.
	pub(t, s, w, sid, "C", 10, p, created("10", "last"))
	if _, e := s.Publish(w, sid, "C", 10, []Record{created("10", "not last")}, p); !errors.Is(e, ErrInvalid) {
		t.Fatalf("%v", e)
	}
}
func TestHistoryCountExpiryAndPin(t *testing.T) {
	s, now := clockStore(t)
	p := Policy{History: true, MaxTurns: 2, Days: 2}
	for i := 1; i <= 4; i++ {
		if i == 2 {
			if e := s.Pin("w", "s", "1", true); e != nil {
				t.Fatal(e)
			}
		}
		pub(t, s, "w", "s", fmt.Sprint(i), int64(i), p, created("o", "b"))
		*now = now.Add(time.Hour)
	}
	read(t, s, "w", "s", "1", "ready")
	read(t, s, "w", "s", "2", "superseded")
	read(t, s, "w", "s", "3", "superseded")
	read(t, s, "w", "s", "4", "ready")
	at := read(t, s, "w", "s", "1", "ready").SealedAt
	*now = time.UnixMilli(at).Add(48 * time.Hour)
	read(t, s, "w", "s", "1", "expired")
	if err := s.Pin("w", "s", "1", true); err == nil {
		t.Fatal("renewed expired body")
	}
	if err := s.Configure("w", "s", Policy{History: true, Days: 1}); err != nil {
		t.Fatal(err)
	}
	read(t, s, "w", "s", "4", "expired")
	if n, d := (Policy{History: true}).limits(); n != 100 || d != 30 {
		t.Fatal(n, d)
	}
	if n, d := (Policy{}).limits(); n != 1 || d != 7 {
		t.Fatal(n, d)
	}
}
func TestSecurityAndPartialScopes(t *testing.T) {
	s, _ := clockStore(t)
	good := created("g", "+")
	secret := mod("secret", "never-on-disk-AAAA", "never-on-disk-BBBB")
	secret.RelPath = ".env"
	p := Policy{History: true}
	r := pub(t, s, "w", "s", "mixed", 1, p, good, secret)
	if r.Status != "partial" || r.Records[1].Before != "" || r.Records[1].Reason != "sensitive" {
		t.Fatalf("%#v", r)
	}
	files, _ := os.ReadDir(s.root)
	for _, f := range files {
		b, e := os.ReadFile(s.path(f.Name()))
		if e == nil && strings.Contains(string(b), "never-on-disk") {
			t.Fatal("secret persisted")
		}
	}
	for _, bad := range []string{"D:/keys", "../a", `dir\file`, "x/a:foo", "./foo", "dir//file", "a\x00b"} {
		r := mod("o", "x", "y")
		r.RelPath = bad
		if _, e := s.Publish("w", "s", "bad", 2, []Record{r}, p); !errors.Is(e, ErrInvalid) {
			t.Fatalf("%q: %v", bad, e)
		}
	}
	if _, e := s.Read("w", "../other", "mixed"); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	if e := s.Configure("w", "s", Policy{}); e != nil {
		t.Fatal(e)
	}
	read(t, s, "w", "s", "mixed", "superseded")
	add := created("o", "")
	r = pub(t, s, "w", "s", "empty-file", 3, Policy{}, add)
	if r.Status != "ready" {
		t.Fatalf("missing->empty is not net zero: %v", r.Status)
	}
}
func TestCandidateMustFitBesidePriorAndBeReadable(t *testing.T) {
	s, _ := clockStore(t)
	p := Policy{}
	pub(t, s, "w", "s", "first", 1, p, created("o", "first"))
	l, i, e := s.open()
	if e != nil {
		t.Fatal(e)
	}
	v := i.Entries[key("turn", "w", "s", "first")]
	l.Release()
	s.sessionLimit = v.Size + 12
	q := pub(t, s, "w", "s", "second", 2, p, created("o", "second"))
	if q.Status != "quota" {
		t.Fatal(q.Status)
	}
	read(t, s, "w", "s", "first", "ready")
	s.sessionLimit = maxSession
	// Simulate process death after the pending manifest and before publication.
	l, i, e = s.open()
	if e != nil {
		t.Fatal(e)
	}
	pending := key("turn", "w", "s", "orphan")
	i.Pending = pending
	if e = s.save(i); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(s.body(pending), []byte("orphaned"), 0600); e != nil {
		t.Fatal(e)
	}
	l.Release()
	read(t, s, "w", "s", "first", "ready")
	if _, e = os.Stat(s.body(pending)); !os.IsNotExist(e) {
		t.Fatalf("orphan: %v", e)
	}
	pub(t, s, "w", "s", "third", 3, p, created("o", "third"))
	k := key("turn", "w", "s", "third")
	if e = os.WriteFile(s.body(k), []byte("{}"), 0600); e != nil {
		t.Fatal(e)
	}
	r, e := s.Read("w", "s", "third")
	if !errors.Is(e, ErrCorrupt) || r.Status != "unavailable" || len(r.Records) != 0 {
		t.Fatalf("%#v %v", r, e)
	}
}
func TestConcurrentStoresAndClear(t *testing.T) {
	root := t.TempDir()
	s := New(root)
	p := Policy{}
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for n := 1; n <= 8; n++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			instance := New(root)
			e := instance.Pending("w", "s", fmt.Sprint(n), int64(n))
			if errors.Is(e, ErrClosed) {
				errs <- nil
				return
			}
			if e == nil {
				_, e = instance.Publish("w", "s", fmt.Sprint(n), int64(n), []Record{created("op", fmt.Sprint(n))}, p)
			}
			errs <- e
		}(n)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatal(e)
		}
	}
	read(t, s, "w", "s", "8", "ready")
	if e := s.ClearSession("w", "s"); e != nil {
		t.Fatal(e)
	}
	read(t, s, "w", "s", "8", "cleared")
	if r := pub(t, s, "w", "s", "late", 7, p, created("o", "b")); r.Status != "cleared" {
		t.Fatal(r)
	}
	paths, _ := filepath.Glob(filepath.Join(root, "*.review"))
	if len(paths) != 0 {
		t.Fatalf("bodies remain: %d", len(paths))
	}
}
func TestStrictRawAndSerializedLimits(t *testing.T) {
	s, _ := clockStore(t)
	r := mod("op", "a", strings.Repeat("x", maxFile+1))
	a := pub(t, s, "w", "s", "large", 1, Policy{}, r)
	if a.Status != "metadata" {
		t.Fatal(a.Status)
	}
	r = mod("o", "a\r\n", "a\n")
	a = pub(t, s, "w", "s", "eol", 2, Policy{History: true}, r)
	if a.Status != "partial" || a.Records[0].Before != "a\r\n" {
		t.Fatal(a)
	}
	b, _ := json.Marshal(a)
	if !strings.Contains(string(b), `"beforeExists":true`) {
		t.Fatal("wrong wire shape")
	}
}
