package turnreview

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
)

func TestDeleteBySessionAcrossOwners(t *testing.T) {
	s, _ := clockStore(t)
	for _, sc := range []string{"A", "B"} {
		pub(t, s, sc, "same", "t", 1, Policy{}, created("o", "b"))
	}
	pub(t, s, "B", "keep", "t", 1, Policy{}, created("o", "b"))
	if e := s.ClearSessionID("same"); e != nil {
		t.Fatal(e)
	}
	read(t, s, "A", "same", "t", "cleared")
	read(t, s, "B", "same", "t", "cleared")
	read(t, s, "B", "keep", "t", "ready")
	if r := pub(t, s, "newscope", "same", "later", 9, Policy{}, created("o", "b")); r.Status != "cleared" {
		t.Fatal(r.Status)
	}
	if e := s.ClearAll(); e != nil {
		t.Fatal(e)
	}
	read(t, s, "B", "keep", "t", "cleared")
	if r := pub(t, s, "B", "keep", "late", 9, Policy{}, created("o", "b")); r.Status != "cleared" {
		t.Fatal(r.Status)
	}
	if r := pub(t, s, "B", "new", "new", s.now().UnixMicro()+1, Policy{}, created("o", "b")); r.Status != "ready" {
		t.Fatal(r.Status)
	}
}
func TestSeparateProcesses(t *testing.T) {
	if v := os.Getenv("DATALENS_TURNREVIEW_TEST_GENERATION"); v != "" {
		n, e := strconv.Atoi(v)
		if e != nil {
			t.Fatal(e)
		}
		dir := os.Getenv("DATALENS_TURNREVIEW_TEST_ROOT")
		if _, e := os.Stat(filepath.Join(dir, "fixture-marker")); e != nil {
			t.Fatal(e)
		}
		pub(t, New(dir), "w", "s", v, int64(n), Policy{}, created("o", v))
		return
	}
	dir := t.TempDir()
	if e := os.WriteFile(filepath.Join(dir, "fixture-marker"), nil, 0600); e != nil {
		t.Fatal(e)
	}
	var wg sync.WaitGroup
	for n := 1; n <= 3; n++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			cmd := exec.Command(os.Args[0], "-test.run=^TestSeparateProcesses$")
			cmd.Env = append(os.Environ(), "DATALENS_TURNREVIEW_TEST_GENERATION="+strconv.Itoa(n), "DATALENS_TURNREVIEW_TEST_ROOT="+dir)
			if out, e := cmd.CombinedOutput(); e != nil {
				t.Errorf("worker %d: %v: %s", n, e, out)
			}
		}(n)
	}
	wg.Wait()
	read(t, New(dir), "w", "s", "3", "ready")
	p, _ := filepath.Glob(filepath.Join(dir, "*.review"))
	if len(p) != 1 {
		t.Fatalf("surviving bodies %d", len(p))
	}
}
func BenchmarkPublishAndRead(b *testing.B) {
	for _, count := range []int{1, 10, 100} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			s := New(b.TempDir())
			rs := make([]Record, count)
			for n := range rs {
				rs[n] = created(fmt.Sprint(n), "updated contents\n")
				rs[n].RelPath = fmt.Sprintf("src/file%d.go", n)
			}
			b.ResetTimer()
			for n := 0; n < b.N; n++ {
				turn := fmt.Sprint(n)
				if e := s.Pending("w", "s", turn, int64(n+1)); e != nil {
					b.Fatal(e)
				}
				if r, e := s.Publish("w", "s", turn, int64(n+1), rs, Policy{}); e != nil || r.Status != "ready" {
					b.Fatal(r.Status, e)
				}
				if r, e := s.Read("w", "s", turn); e != nil || len(r.Records) != count {
					b.Fatal(r.Status, e)
				}
			}
		})
	}
}
