package isolation

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func fixture(t *testing.T) (*Manager, string) {
	t.Helper()
	root := t.TempDir()
	m := New(Deps{})
	m.home = t.TempDir()
	t.Setenv("PATH", t.TempDir())
	if _, err := exec.LookPath("git"); err == nil {
		t.Fatal("test expects Git unavailable")
	}
	return m, root
}
func write(t *testing.T, dir, rel, value string) {
	t.Helper()
	p := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(value), 0644); err != nil {
		t.Fatal(err)
	}
}
func readBack(t *testing.T, dir, rel, want string) {
	t.Helper()
	b, e := os.ReadFile(filepath.Join(dir, rel))
	if e != nil || string(b) != want {
		t.Fatalf("read %s=%q, err=%v want=%q", rel, b, e, want)
	}
}
func add(t *testing.T, m *Manager, dir string) Info {
	t.Helper()
	i, e := m.Create(dir, "session-1")
	if e != nil {
		t.Fatal(e)
	}
	if !IsSnapshot(i.Name) || i.BaseRef != i.Name || i.Provider != "snapshot" {
		t.Fatal(i)
	}
	return i
}
func preview(t *testing.T, m *Manager, d string, i Info) Preview {
	t.Helper()
	p, e := m.Preview(d, i.Name)
	if e != nil {
		t.Fatal(e)
	}
	return p
}
func apply(t *testing.T, m *Manager, d string, i Info, p Preview, selected ...string) Result {
	t.Helper()
	r, e := m.Apply(d, i.Name, p.PlanID, selected)
	if e != nil {
		t.Fatal(e)
	}
	if r.Applied != len(selected) {
		t.Fatalf("unexpected apply %+v", r)
	}
	return r
}

// If this platform cannot enforce the required share mode, an old file
// must be blocked at preview (no actionable approval), not only at commit.
func assertNoRetirement(t *testing.T, p Preview) {
	t.Helper()
	if len(p.Files) == 0 || p.PlanID != "" {
		t.Fatal("unsupported overwrite approval", p)
	}
	for _, f := range p.Files {
		if f.Status != "blocked" || f.Reason == "" {
			t.Fatal("missing platform reason", f)
		}
	}
}
func TestParallelDirectoriesWithoutGit(t *testing.T) {
	m, d := fixture(t)
	const original = "一\r\n---a\r\n二\r\n---b\r\n三"
	write(t, d, "src/file.txt", original)
	write(t, d, ".env", "ignored")
	write(t, d, ".cadt/secret", "ignored")
	write(t, d, "node_modules/big", "ignored")
	a := add(t, m, d)
	b := add(t, m, d)
	for _, f := range []string{".env", ".cadt", "node_modules", ".git"} {
		if _, e := os.Stat(filepath.Join(a.Path, f)); !os.IsNotExist(e) {
			t.Fatal(f, e)
		}
	}
	if a.Copied != 1 || b.Copied != 1 || a.Name == b.Name {
		t.Fatal(a, b)
	}
	write(t, a.Path, "src/file.txt", strings.Replace(original, "一", "甲", 1))
	write(t, b.Path, "src/file.txt", strings.Replace(original, "三", "丙", 1))
	readBack(t, d, "src/file.txt", original)
	p1, p2 := preview(t, m, d, a), preview(t, m, d, b)
	if !canRetireOriginal {
		assertNoRetirement(t, p1)
		assertNoRetirement(t, p2)
		readBack(t, d, "src/file.txt", original)
		return
	}
	write(t, d, "src/file.txt", strings.Replace(original, "二", "乙", 1))
	apply(t, m, d, a, p1, "src/file.txt")
	apply(t, m, d, b, p2, "src/file.txt")
	readBack(t, d, "src/file.txt", "甲\r\n---a\r\n乙\r\n---b\r\n丙")
	if _, e := m.Apply(d, a.Name, p1.PlanID, []string{"src/file.txt"}); e == nil {
		t.Fatal("approval was replayed")
	}
	if len(preview(t, m, d, a).Files) > 0 || len(preview(t, m, d, b).Files) > 0 {
		t.Fatal("checkpoint was lost")
	}
	write(t, a.Path, "src/file.txt", "新\r\n---a\r\n二\r\n---b\r\n三")
	apply(t, m, d, a, preview(t, m, d, a), "src/file.txt")
	readBack(t, d, "src/file.txt", "新\r\n---a\r\n乙\r\n---b\r\n丙")
	if l, e := m.List(d); e != nil || len(l) != 2 {
		t.Fatal(l, e)
	}
	path, e := m.Archive(d, a.Name)
	if e != nil {
		t.Fatal(e)
	}
	readBack(t, path, "src/file.txt", "新\r\n---a\r\n二\r\n---b\r\n三")
	if l, e := m.List(d); e != nil || len(l) != 1 || l[0].Name != b.Name {
		t.Fatal(l, e)
	}
	if _, e := os.Stat(filepath.Join(d, ".git")); !os.IsNotExist(e) {
		t.Fatal("created repository")
	}
}

func TestRealConflictAndSelection(t *testing.T) {
	m, d := fixture(t)
	write(t, d, "conflict", "base\n")
	write(t, d, "ok", "base\n")
	i := add(t, m, d)
	write(t, d, "conflict", "leader\n")
	write(t, i.Path, "conflict", "peer\n")
	write(t, i.Path, "ok", "good\n")
	p := preview(t, m, d, i)
	if !canRetireOriginal {
		assertNoRetirement(t, p)
		readBack(t, d, "conflict", "leader\n")
		readBack(t, d, "ok", "base\n")
		return
	}
	if len(p.Files) != 2 || p.Files[0].Status != "conflict" || p.Files[1].Status != "ok" {
		t.Fatal(p)
	}
	if _, e := m.Apply(d, i.Name, p.PlanID, []string{"conflict"}); e == nil {
		t.Fatal("conflict authorized")
	}
	apply(t, m, d, i, preview(t, m, d, i), "ok")
	readBack(t, d, "conflict", "leader\n")
	readBack(t, d, "ok", "good\n")
	if p := preview(t, m, d, i); len(p.Files) != 1 || p.Files[0].Status != "conflict" {
		t.Fatal(p)
	}
	if _, e := m.Detail(d, i.Name, "conflict"); e != nil {
		t.Fatal(e)
	}
	if _, e := m.Detail(d, i.Name, "../other"); e == nil {
		t.Fatal("escaped")
	}
}

func TestCreateDeleteAndStaleApproval(t *testing.T) {
	m, d := fixture(t)
	i := add(t, m, d)
	write(t, i.Path, "nested/新建.txt", "value")
	p := preview(t, m, d, i)
	write(t, i.Path, "nested/新建.txt", "different")
	if _, e := m.Apply(d, i.Name, p.PlanID, []string{"nested/新建.txt"}); e == nil {
		t.Fatal("accepted stale draft")
	}
	apply(t, m, d, i, preview(t, m, d, i), "nested/新建.txt")
	readBack(t, d, "nested/新建.txt", "different")
	if e := os.Remove(filepath.Join(i.Path, "nested/新建.txt")); e != nil {
		t.Fatal(e)
	}
	if !canRetireOriginal {
		assertNoRetirement(t, preview(t, m, d, i))
		readBack(t, d, "nested/新建.txt", "different")
		return
	}
	apply(t, m, d, i, preview(t, m, d, i), "nested/新建.txt")
	if _, e := os.Stat(filepath.Join(d, "nested/新建.txt")); !os.IsNotExist(e) {
		t.Fatal(e)
	}
}
func TestMergeBehavior(t *testing.T) {
	for _, tc := range []struct {
		name, base, head, draft, want string
		conflict                      bool
	}{
		{"same", "a\n", "b\n", "b\n", "b\n", false},
		{"separate", "a\nb\nc", "A\nb\nc", "a\nb\nC", "A\nb\nC", false},
		{"sameInsert", "a\nb\n", "a\nx\nb\n", "a\ny\nb\n", "", true},
		{"adjacent", "a\nb\n", "A\nb\n", "a\nB\n", "", true},
		{"deleteChange", "a\nb\nc\n", "a\nc\n", "a\nB\nc\n", "", true},
		{"binary", "x\x00a", "x\x00b", "x\x00c", "", true},
		{"ambiguous", "X\nX\nc\nd\n", "X\nc\nd\n", "X\nX\nc\nZ\n", "", true},
		{"overlapPlus", "a\nb\nc\nd\ne\n", "A\nb\nC\nd\ne\n", "A\nb\nc\nd\nE\n", "A\nb\nC\nd\nE\n", false},
		{"bomAndEOF", "\ufeffa\nb\nc", "\ufeffA\nb\nc", "\ufeffa\nb\nc\n", "\ufeffA\nb\nc\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v, e := mergeText([]byte(tc.base), []byte(tc.head), []byte(tc.draft))
			if (e != nil) != tc.conflict || string(v) != tc.want {
				t.Errorf("%q, %v", v, e)
			}
		})
	}
	if _, e := mergeText(bytes.Repeat([]byte("a"), maxTextBytes+1), []byte("A"), []byte("B")); e == nil {
		t.Fatal("budget")
	}
}
