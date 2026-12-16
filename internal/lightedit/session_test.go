package lightedit

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func editorFixture(t *testing.T) (*Session, string, string) {
	t.Helper()
	dir := t.TempDir()
	a, b := filepath.Join(dir, "一 号.md"), filepath.Join(dir, "二.log")
	for _, path := range []string{a, b} {
		if err := os.WriteFile(path, []byte("alpha\nbeta"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	s := &Session{Dir: filepath.Join(dir, "drafts"), Owner: "main"}
	r, err := s.Prepare(a, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Commit(r.Ticket, false); err != nil {
		t.Fatal(err)
	}
	return s, a, b
}

func TestEditorSwitchTicketAndRecovery(t *testing.T) {
	s, a, b := editorFixture(t)
	if _, err := s.Apply("edit", 1, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Apply("draft", 2, "changed"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Prepare(a+".missing", false); err == nil {
		t.Fatal("missing file accepted")
	}
	if s.Path != a || !s.Dirty {
		t.Fatal("failed switch dropped document")
	}
	r, err := s.Prepare(b, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Commit(r.Ticket, false); err == nil {
		t.Fatal("dirty switch allowed")
	}
	second, err := s.Prepare(b, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Commit(r.Ticket, true); !errors.Is(err, ErrStale) {
		t.Fatal("stale ticket accepted", err)
	}
	restored := &Session{Owner: s.Owner, Dir: s.Dir}
	old, err := restored.Prepare(a, false)
	if err != nil || old.Draft == nil || *old.Draft != "changed" || old.Changed {
		t.Fatal("recovery failed", err, old)
	}
	if _, err = restored.Commit(old.Ticket, false); err != nil {
		t.Fatal(err)
	}
	if _, err = restored.Apply("recover", 0, "different"); !errors.Is(err, ErrStale) {
		t.Fatal("unverified draft accepted")
	}
	if _, err = restored.Apply("recover", 0, "changed"); err != nil || !restored.Dirty {
		t.Fatal(err)
	}
	if _, err = s.Commit(second.Ticket, true); err != nil {
		t.Fatal(err)
	}
	if s.Dirty || s.Path != b || s.Generation != 2 || s.Revision != 0 {
		t.Fatal("wrong new session", s)
	}
	if _, _, ok, err := ReadDraft(s.Dir, s.Owner, a); ok || err != nil {
		t.Fatal("discard did not clear draft", err)
	}
	if _, err = s.Commit(second.Ticket, true); !errors.Is(err, ErrStale) {
		t.Fatal("ticket replay accepted")
	}
}

func TestEditorCannotOverwriteAfterConflictOrRecover(t *testing.T) {
	s, a, _ := editorFixture(t)
	if _, err := s.Apply("draft", 2, "edit"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Apply("clear", 1, ""); !errors.Is(err, ErrStale) {
		t.Fatal("stale clear accepted")
	}
	if err := os.WriteFile(a, []byte("external"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"check", "save"} {
		if r, err := s.Apply(op, 2, "edit"); err != nil || !r.Changed || !s.Dirty {
			t.Fatalf("%s: %v %v", op, r, err)
		}
	}
	restored := &Session{Dir: s.Dir, Owner: s.Owner}
	old, err := restored.Prepare(a, false)
	if err != nil || !old.Changed || old.Draft == nil {
		t.Fatal(old, err)
	}
	if _, err = restored.Commit(old.Ticket, false); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"recover", "save"} {
		if r, err := restored.Apply(op, 0, *old.Draft); err != nil || !r.Changed || !restored.Dirty {
			t.Fatalf("%s: %v %v", op, r, err)
		}
	}
	if buf, _ := os.ReadFile(a); string(buf) != "external" {
		t.Fatal("lost external edit")
	}
}

func TestEditorSaveCopyAndRevision(t *testing.T) {
	s, a, b := editorFixture(t)
	if _, err := s.Apply("draft", 2, "new"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Apply("save", 2, "new"); err != nil || s.Dirty {
		t.Fatal(err)
	}
	if _, err := s.Apply("draft", 2, "stale"); !errors.Is(err, ErrStale) {
		t.Fatal("draft replayed after save")
	}
	if buf, _ := os.ReadFile(a); string(buf) != "new" {
		t.Fatal("save missing")
	}
	if err := SaveCopy(b, "overwritten"); err == nil {
		t.Fatal("copy overwrote existing file")
	}
	if err := SaveCopy(b+".copy", "new"); err != nil {
		t.Fatal(err)
	}
	if buf, _ := os.ReadFile(b + ".copy"); string(buf) != "new" {
		t.Fatal("copy missing")
	}
	if buf, _ := os.ReadFile(b); string(buf) != "alpha\nbeta" {
		t.Fatal("copy changed target")
	}
}

func TestEditorReadOnlySessionRejectsUpdates(t *testing.T) {
	s, _, b := editorFixture(t)
	if err := os.WriteFile(b, []byte("first\r\nsecond\nthird"), 0600); err != nil {
		t.Fatal(err)
	}
	r, err := s.Prepare(b, false)
	if err != nil || r.ReadOnly == "" {
		t.Fatal("mixed line endings admitted", err)
	}
	if _, err = s.Commit(r.Ticket, false); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"edit", "draft", "save", "unexpected"} {
		if _, err := s.Apply(op, 1, "replacement"); err == nil {
			t.Fatal("forbidden operation succeeded", op)
		}
	}
}

func TestLightEditorDuplicateScope(t *testing.T) {
	l := Windows{slots: map[string]*lightSlot{"a": {owner: "one", key: "same"}, "b": {owner: "two", key: "same"}}}
	if l.findLocked("one", "same") != "a" || l.findLocked("two", "same") != "b" || l.findLocked("three", "same") != "" {
		t.Fatal("duplicate index leaked across parents")
	}
	l.Remove("a")
	if l.findLocked("one", "same") != "" || l.findLocked("two", "same") != "b" {
		t.Fatal("sibling removed")
	}
}
