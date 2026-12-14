package isolation

import (
	"os"
	"path/filepath"
	"testing"
)

func TestProjectDenyBeforeAndAfterPreview(t *testing.T) {
	m, d := fixture(t)
	for _, name := range []string{"ok", "secret/a.txt", "gone"} {
		write(t, d, name, "original")
	}
	w := add(t, m, d)
	for _, name := range []string{"ok", "secret/a.txt"} {
		write(t, w.Path, name, "candidate")
	}
	if e := os.Remove(filepath.Join(w.Path, "gone")); e != nil {
		t.Fatal(e)
	}
	p := preview(t, m, d, w)
	if !canRetireOriginal {
		assertNoRetirement(t, p)
		write(t, d, ".cadt/permissions.json", "{\"read\":{\"deny\":[\"secret/**\"]}}")
		if _, e := m.Preview(d, w.Name); e == nil {
			t.Fatal("read-denied file")
		}
		return
	}
	if len(p.Files) != 3 || p.PlanID == "" {
		t.Fatal(p)
	}
	const policy = ".cadt/permissions.json"
	write(t, d, policy, `{"version":1,"write":{"allow":["**"],"deny":["SECRET/**/*.txt"]},"delete":{"deny":["gone"]}}`)
	r, e := m.Apply(d, w.Name, p.PlanID, []string{"ok", "secret/a.txt", "gone"})
	if e != nil || r.Applied != 1 || r.Skipped != 2 || r.Files[1].Status != "blocked" || r.Files[2].Status != "blocked" {
		t.Fatal(r, e)
	}
	readBack(t, d, "ok", "candidate")
	readBack(t, d, "secret/a.txt", "original")
	readBack(t, d, "gone", "original")
	if p = preview(t, m, d, w); p.PlanID != "" || len(p.Files) != 2 {
		t.Fatal(p)
	}
	write(t, d, policy, `{"write":{"deny":["**"]}}`)
	if _, e = m.Apply(d, w.Name, "", []string{"secret/a.txt"}); e == nil {
		t.Fatal("empty token")
	}
	write(t, d, policy, "{}")
	p = preview(t, m, d, w)
	write(t, d, policy, `{"write":{"deny":false}}`)
	if _, e = m.Apply(d, w.Name, p.PlanID, []string{"secret/a.txt"}); e == nil {
		t.Fatal("malformed policy")
	}
	readBack(t, d, "secret/a.txt", "original")
	write(t, d, policy, `{"read":{"deny":["secret/**"]}}`)
	if _, e = m.Create(d, "second"); e == nil {
		t.Fatal("copied a read-denied path")
	}
	if _, e = m.Preview(d, w.Name); e == nil {
		t.Fatal("exposed a read-denied file")
	}
}

func TestProjectGlobCompatibility(t *testing.T) {
	for _, c := range []struct {
		glob, path string
		matches    bool
	}{
		{"**/face.ts", "face.ts", true},
		{"**/face.ts", "dir/Face.ts", true},
		{"a/*.go", "a/sub/f.go", false},
		{"a/**", "a", true},
		{"a/**", "a/sub/f.go", true},
		{"d:/plain/dir/**", "D:/plain/dir/foo", true},
		{"docs/file[1].md", "docs/file1.md", false},
		{"docs/file[1].md", "docs/file[1].md", true},
	} {
		r, e := compilePathRule(c.glob)
		if e != nil || r.MatchString(c.path) != c.matches {
			t.Errorf("%+v %v", c, e)
		}
	}
}
