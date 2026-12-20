package fileio

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

func TestObservedCheckedWrite(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "source.md")
	yes := func() bool { return true }
	original := "uncommitted\\r\\n"
	if err := os.WriteFile(p, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	v, e := DocumentVersion(p)
	if e != nil {
		t.Fatal(e)
	}
	saved, r, e := SaveTextWithReceipt(p, "turn\\n", "crlf", true, "utf-8", v, false, yes)
	if e != nil || !saved.OK || r == nil || r.Before != original || !r.BeforeExists {
		t.Fatal(saved, r, e)
	}
	disk, e := os.ReadFile(p)
	if e != nil || r.After != string(disk) || r.AfterVersion != saved.Version {
		t.Fatal("actual after bytes", r, e)
	}
	saved, r, e = SaveTextWithReceipt(p, "stale", "lf", false, "utf-8", v, false, yes)
	if e != nil || saved == nil || !saved.Conflict || r != nil {
		t.Fatal("stale", saved, r, e)
	}
	if _, _, e = SaveTextWithReceipt(p, "wrong", "lf", false, "utf-8", "", false, yes); !errors.Is(e, ErrReceiptUnavailable) {
		t.Fatal("missing evidence", e)
	}
	if _, _, e = SaveTextWithReceipt(p, strings.Repeat("x", receiptLimit+1), "lf", false, "utf8", saved.Version, false, yes); !errors.Is(e, ErrReceiptUnavailable) {
		t.Fatal(e)
	}
	p2 := filepath.Join(dir, "new.txt")
	saved, r, e = SaveTextWithReceipt(p2, "created", "lf", false, "utf-8", "", true, yes)
	if e != nil || !saved.OK || r.BeforeExists || r.BeforeVersion != "" {
		t.Fatal(r, saved, e)
	}
	saved, _, e = SaveTextWithReceipt(p2, "must not replace", "lf", false, "utf-8", "", true, yes)
	if e != nil || !saved.Conflict {
		t.Fatal(saved, e)
	}
}
func BenchmarkTurnReviewWrite(b *testing.B) {
	for _, n := range []int{1, 10, 50, 100} {
		for _, cap := range []bool{false, true} {
			b.Run(fmt.Sprintf("files-%d/receipt-%t", n, cap), func(b *testing.B) {
				d := b.TempDir()
				paths := make([]string, n)
				versions := make([]string, n)
				for i := range paths {
					p := filepath.Join(d, fmt.Sprintf("%d.txt", i))
					if err := os.WriteFile(p, []byte("user initial"), 0600); err != nil {
						b.Fatal(err)
					}
					paths[i] = p
					versions[i], _ = DocumentVersion(p)
				}
				content := strings.Repeat("text ", 512)
				b.ReportAllocs()
				b.ResetTimer()
				timings := make([]time.Duration, 0, b.N)
				for j := 0; j < b.N; j++ {
					start := time.Now()
					for i, p := range paths {
						if n == 50 {
							i = 0
							p = paths[0]
						} // same-file hot repeat
						var r *SaveFileResult
						var e error
						if cap {
							r, _, e = SaveTextWithReceipt(p, content, "lf", false, "utf-8", versions[i], false, func() bool { return true })
						} else {
							r, e = (&Files{}).SaveFileChecked(p, content, "lf", false, "utf-8", versions[i])
						}
						if e != nil || !r.OK {
							b.Fatal(r, e)
						}
						versions[i] = r.Version
					}
					timings = append(timings, time.Since(start))
				}
				b.StopTimer()
				sort.Slice(timings, func(i, j int) bool { return timings[i] < timings[j] })
				if len(timings) > 0 {
					b.ReportMetric(float64(timings[(len(timings)-1)/2].Microseconds())/1000, "p50-ms")
					b.ReportMetric(float64(timings[(95*len(timings)+99)/100-1].Microseconds())/1000, "p95-ms")
				}
			})
		}
	}
}
