package lightedit

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRecoveryScopedAndRecoverable(t *testing.T) {
	p := sampleDocument(t, []byte("original"))
	dir := filepath.Join(t.TempDir(), "drafts")
	_, v, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, ok, e := ReadDraft(dir, "a", p); ok || e != nil {
		t.Fatal(e)
	}
	if e := WriteDraft(dir, "a", p, v, "guarded"); e != nil {
		t.Fatal(e)
	}
	if e := WriteDraft(dir, "b", p, v, "other"); e != nil {
		t.Fatal(e)
	}
	if e := WriteDraft(dir, "a", p, v, strings.Repeat("x", maxDraftText+1)); e == nil {
		t.Fatal("over quota")
	}
	if e := os.Remove(p); e != nil {
		t.Fatal(e)
	}
	if text, version, ok, e := ReadDraft(dir, "a", p); e != nil || !ok || text != "guarded" || version != v {
		t.Fatalf("lost recovery %q %v", text, e)
	}
	if e := os.WriteFile(p, []byte("new source"), 0600); e != nil {
		t.Fatal(e)
	}
	if changed, e := Changed(p, v); e != nil || !changed {
		t.Fatal("stale draft not recognized")
	}
	if e := RemoveDraft(dir, "a", p); e != nil {
		t.Fatal(e)
	}
	if e := RemoveDraft(dir, "a", p); e != nil {
		t.Fatal(e)
	}
	if _, _, ok, e := ReadDraft(dir, "a", p); ok || e != nil {
		t.Fatal("removed draft present")
	}
	if text, _, ok, e := ReadDraft(dir, "b", p); e != nil || !ok || text != "other" {
		t.Fatal("other workspace affected")
	}
	assertBytes(t, p, []byte("new source"))
}

func TestCorruptDraftDoesNotOverwrite(t *testing.T) {
	p := sampleDocument(t, []byte("untouched"))
	dir := t.TempDir()
	if e := WriteDraft(dir, "", p, "version", "text"); e != nil {
		t.Fatal(e)
	}
	name, _, err := location(dir, "", p)
	if err != nil {
		t.Fatal(err)
	}
	b, e := os.ReadFile(name)
	if e != nil {
		t.Fatal(e)
	}
	other, _, err := location(dir, "other", p)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(other, b, 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, ok, e := ReadDraft(dir, "other", p); ok || e == nil {
		t.Fatal("accepted a draft belonging to a different owner")
	}
	b = []byte(strings.Replace(string(b), "text", "tampered", 1))
	if e = os.WriteFile(name, b, 0600); e != nil {
		t.Fatal(e)
	}
	if _, _, ok, e := ReadDraft(dir, "", p); ok || e == nil {
		t.Fatal("tamper accepted")
	}
	assertBytes(t, p, []byte("untouched"))
}
