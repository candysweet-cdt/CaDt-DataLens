package lightedit

import (
	"bytes"
	"datalens/internal/chardec"
	"datalens/internal/fileio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func sampleDocument(t *testing.T, body []byte) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "测试 source.txt")
	if err := os.WriteFile(p, body, 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func assertBytes(t *testing.T, p string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(p)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("unexpected saved bytes: got %d, want %d, error %v", len(got), len(want), err)
	}
}

func TestLightRoundTrip(t *testing.T) {
	cases := []struct {
		enc, eol string
		bom      bool
		sample   string
	}{
		{"utf-8", "crlf", true, "中文🙂"},
		{"utf-8", "lf", false, "中文🙂"},
		{"gbk", "crlf", false, "中文"},
		{"gb18030", "crlf", false, "中文🙂"},
	}
	for _, tc := range cases {
		t.Run(tc.enc+tc.eol, func(t *testing.T) {
			data, err := chardec.BuildDocumentBytes(tc.sample+"\nend", tc.eol, tc.bom, tc.enc)
			if err != nil {
				t.Fatal(err)
			}
			p := sampleDocument(t, data)
			f, v, err := Open(p)
			if err != nil || f.Enc != tc.enc || v == "" || ReadOnlyReason(f) != "" {
				t.Fatalf("open=%+v, version=%s, err=%v", f, v, err)
			}
			if changed, e := Changed(p, v); e != nil || changed {
				t.Fatalf("unexpected change %v, %v", changed, e)
			}
			if tc.enc == "gbk" {
				if _, e := Save(p, "中文🙂", v); e == nil {
					t.Fatal("lossy conversion")
				}
				assertBytes(t, p, data)
			}
			// An intermediate ASCII-only save cannot reset the editor to
			// UTF-8 or change the next line ending to LF.
			nv, e := Save(p, "ascii", v)
			if e != nil || nv == v || nv == "" {
				t.Fatalf("save=%s, %v", nv, e)
			}
			nv, e = Save(p, tc.sample+"\nend", nv)
			if e != nil || nv == "" {
				t.Fatal(e)
			}
			assertBytes(t, p, data)
			if changed, e := Changed(p, nv); e != nil || changed {
				t.Fatalf("bad receipt %v, %v", changed, e)
			}
		})
	}
}

func TestLightReadOnlyAndLimits(t *testing.T) {
	for _, b := range [][]byte{[]byte("mixed\r\nline\n"), []byte("x\ry"), {0x81, 0x30, 0x81}, {0, 1, 2}, bytes.Repeat([]byte("a"), (10<<20)+1)} {
		p := sampleDocument(t, b)
		d, v, e := Open(p)
		if e != nil || ReadOnlyReason(d) == "" {
			t.Fatalf("must not silently normalize %d bytes: err=%v", len(b), e)
		}
		if _, e := Save(p, "edited", v); e == nil {
			t.Fatal("wrote read-only file")
		}
		assertBytes(t, p, b)
	}
	p := sampleDocument(t, []byte("unchanged"))
	_, v, e := Open(p)
	if e != nil {
		t.Fatal(e)
	}
	for _, bad := range []string{strings.Repeat("x", (10<<20)+1), "\xff", "xx\x00yy", "one\rtwo"} {
		if _, e = Save(p, bad, v); e == nil {
			t.Fatal("invalid or oversized content accepted")
		}
	}
	if _, e = Save(p, "force", ""); !errors.Is(e, ErrConflict) {
		t.Fatal("missing baseline must fail")
	}
	assertBytes(t, p, []byte("unchanged"))
}

func TestLightSameMtimeExternalChanges(t *testing.T) {
	for _, scenario := range []string{"overwrite", "recreate", "gone"} {
		t.Run(scenario, func(t *testing.T) {
			original := []byte("base")
			p := sampleDocument(t, original)
			st, err := os.Stat(p)
			if err != nil {
				t.Fatal(err)
			}
			f, v, err := Open(p)
			if err != nil {
				t.Fatal(err)
			}
			want := original
			switch scenario {
			case "overwrite":
				want = []byte("same")
				if err := os.WriteFile(p, want, 0600); err != nil {
					t.Fatal(err)
				}
			case "recreate":
				if err := os.Rename(p, p+".old"); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(p, original, 0600); err != nil {
					t.Fatal(err)
				}
			case "gone":
				if err := os.Remove(p); err != nil {
					t.Fatal(err)
				}
			}
			if scenario != "gone" {
				if err := os.Chtimes(p, time.Now(), st.ModTime()); err != nil {
					t.Fatal(err)
				}
			}
			if changed, e := Changed(p, v); !changed || e != nil {
				t.Fatalf("change not detected: %v, %v", changed, e)
			}
			if _, e := Save(p, "light", v); !errors.Is(e, ErrConflict) {
				t.Fatalf("missing light conflict: %v", e)
			}
			r, e := (&fileio.Files{}).SaveFileChecked(p, "main", "lf", false, "utf-8", f.Version)
			if e != nil || !r.Conflict || r.OK || r.Deleted != (scenario == "gone") {
				t.Fatalf("missing main conflict: %+v %v", r, e)
			}
			if scenario == "gone" {
				if _, e := os.Stat(p); !errors.Is(e, os.ErrNotExist) {
					t.Fatal("deleted target recreated")
				}
			} else {
				assertBytes(t, p, want)
			}
		})
	}
}

func TestMainLightOneWinner(t *testing.T) {
	p := sampleDocument(t, []byte("base"))
	alias := p
	if runtime.GOOS == "windows" {
		alias = strings.ToUpper(p)
	}
	for run := 0; run < 10; run++ {
		f, v, err := Open(p)
		if err != nil {
			t.Fatal(err)
		}
		if a, e := Key(alias); e != nil {
			t.Fatal(e)
		} else if b, e := Key(p); e != nil || a != b {
			t.Fatal("path alias disagreement")
		}
		start := make(chan struct{})
		done := make(chan string, 2)
		light, full := fmt.Sprintf("light %d", run), fmt.Sprintf("full %d", run)
		go func() {
			<-start
			_, e := Save(alias, light, v)
			if e == nil {
				done <- light
				return
			}
			if !errors.Is(e, ErrConflict) {
				t.Errorf("light: %v", e)
			}
			done <- ""
		}()
		go func() {
			<-start
			r, e := (&fileio.Files{}).SaveFileChecked(p, full, "lf", false, "utf-8", f.Version)
			if e == nil && r.OK && r.Version != "" {
				done <- full
				return
			}
			if e != nil || !r.Conflict {
				t.Errorf("main: %+v %v", r, e)
			}
			done <- ""
		}()
		close(start)
		a, b := <-done, <-done
		if (a == "") == (b == "") {
			t.Fatalf("expected exactly one commit, results %q and %q", a, b)
		}
		assertBytes(t, p, []byte(a+b))
	}
}

func TestWriterBlocksReplacement(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows file sharing")
	}
	p := sampleDocument(t, []byte("durable"))
	_, v, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	held, err := os.OpenFile(p, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if _, err := Save(p, "new", v); err == nil {
		t.Fatal("write while another writer is active")
	}
	assertBytes(t, p, []byte("durable"))
	entries, err := os.ReadDir(filepath.Dir(p))
	if err != nil || len(entries) != 1 {
		t.Fatalf("stage was not cleaned: %v %v", entries, err)
	}
}

func TestLightAliases(t *testing.T) {
	p := sampleDocument(t, []byte("before"))
	t.Run("symlink", func(t *testing.T) {
		alias := p + ".link"
		if e := os.Symlink(p, alias); e != nil {
			t.Skip(e)
		}
		k, _ := Key(p)
		if k2, e := Key(alias); e != nil || k != k2 {
			t.Fatalf("alias key: %s, %s, %v", k, k2, e)
		}
		_, v, e := Open(alias)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = Save(alias, "after", v); e != nil {
			t.Fatal(e)
		}
		if _, e = os.Readlink(alias); e != nil {
			t.Fatal("replaced the symlink")
		}
		assertBytes(t, p, []byte("after"))
	})
	t.Run("hardlink", func(t *testing.T) {
		alias := p + ".hard"
		if e := os.Link(p, alias); e != nil {
			t.Skip(e)
		}
		d, v, e := Open(alias)
		if e != nil || ReadOnlyReason(d) == "" {
			t.Fatalf("hardlink should not be split: %v", e)
		}
		if _, e = Save(alias, "split", v); e == nil {
			t.Fatal("unexpected write")
		}
		a, _ := os.Stat(p)
		b, _ := os.Stat(alias)
		if !os.SameFile(a, b) {
			t.Fatal("hardlink unexpectedly split")
		}
	})
}

func TestLightRejectsUnsafePaths(t *testing.T) {
	for _, p := range []string{"", "relative.txt", "../x", "\x00"} {
		if _, e := Key(p); e == nil {
			t.Fatal("unsafe key")
		}
	}
	if runtime.GOOS == "windows" {
		for _, p := range []string{"C:/foo.txt:secret", "C:/CON", "//./pipe/demo", "//?/C:/file.txt"} {
			if _, e := Key(p); e == nil {
				t.Fatalf("accepted %s", p)
			}
		}
	}
}
