package fileio

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestCaDtDiagnosticSourceSelectsUTF16FromBOMAndCRLF(t *testing.T) {
	root := t.TempDir()
	entry := filepath.Join(root, "entry.cdt")
	file := filepath.Join(root, "modules", "中 file.cdt")
	if err := os.Mkdir(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entry, []byte("fn main() {}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	raw := []byte("\xef\xbb\xbf// test\r\n  中😀 read_text(\"gone\")?\r\n")
	if err := os.WriteFile(file, raw, 0600); err != nil {
		t.Fatal(err)
	}
	start := bytes.Index(raw, []byte("read_text"))
	q := bytes.IndexByte(raw, '?')
	files := &Files{}
	res, err := files.OpenCaDtDiagnosticSource(entry, "modules/中 file.cdt", 2, 6, start, start+9, q, q+1)
	if err != nil {
		t.Fatal(err)
	}
	if res.Line != 2 || res.Column != 7 || res.Length != 9 || res.LineText != "  中😀 read_text(\"gone\")?" ||
		res.File == nil || !res.File.HasBom || res.File.Eol != "crlf" || res.File.Version == "" {
		t.Fatalf("unexpected selection result: %#v", res)
	}
	ordinary, err := files.OpenFile(file, "")
	if err != nil || ordinary.Version != res.File.Version {
		t.Fatalf("snapshot mismatch: %v", err)
	}
	for _, sample := range []string{"/absolute.cdt", "../else.cdt", "modules/../entry.cdt", "modules\\中 file.cdt",
		"//server/share/file.cdt", "C:target.cdt", "C:/abs.cdt", "modules/./test.cdt", "modules//test.cdt", "a\u202ertl.cdt"} {
		if _, err := files.OpenCaDtDiagnosticSource(entry, sample, 2, 6, start, start+9, q, q+1); err == nil {
			t.Errorf("unexpected path accepted: %q", sample)
		}
	}
	if _, err := files.OpenCaDtDiagnosticSource(entry, "modules/中 file.cdt", 2, 7, start, start+9, q, q+1); err == nil {
		t.Error("mismatched scalar coordinate accepted")
	}
	if _, err := files.OpenCaDtDiagnosticSource(entry, "modules/中 file.cdt", 2, 6, start, start+9, q-1, q); err == nil {
		t.Error("missing actual propagation character accepted")
	}
}

func TestCaDtDiagnosticSourceRefusesOutsideAlias(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	outside := filepath.Join(other, "source.cdt")
	content := []byte("call()?\n")
	if err := os.WriteFile(outside, content, 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "source.cdt")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("no test symlink available: %v", err)
	}
	if _, err := (&Files{}).OpenCaDtDiagnosticSource(filepath.Join(root, "entry.cdt"), "source.cdt", 1, 1, 0, 4, 6, 7); err == nil {
		t.Fatal("unexpected out-of-root source opened")
	}
}
