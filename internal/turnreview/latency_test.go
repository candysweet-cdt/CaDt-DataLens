package turnreview

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

// Isolated store only: no UI render, real transcript, tool writes or model.
// Keep this as a benchmark, not a wall-clock assertion in the normal gate.
func BenchmarkSealAndFirstReadP95(b *testing.B) {
	for _, n := range []int{1, 10, 100} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			s := New(b.TempDir())
			rs := make([]Record, n)
			before := strings.Repeat("synthetic row\n", 75)
			for k := range rs {
				rs[k] = created(fmt.Sprint(k), before+"one edit\n")
				rs[k].RelPath = fmt.Sprintf("src/%d.txt", k)
			}
			var seals, reads, intents, barriers []time.Duration
			b.ResetTimer()
			for k := 0; k < b.N; k++ {
				turn := fmt.Sprint(k)
				t0 := time.Now()
				epoch, e := s.Barrier("bench", "session")
				if e != nil {
					b.Fatal(e)
				}
				t1 := time.Now()
				if e := s.Pending("bench", "session", turn, int64(k+1), epoch); e != nil {
					b.Fatal(e)
				}
				start := time.Now()
				if len(intents) < 512 {
					intents = append(intents, start.Sub(t1))
					barriers = append(barriers, t1.Sub(t0))
				}
				r, e := s.Publish("bench", "session", turn, int64(k+1), rs, Policy{})
				if e != nil || r.Status != "ready" {
					b.Fatal(r.Status, e)
				}
				sealed := time.Now()
				r, e = s.Read("bench", "session", turn)
				if e != nil || r.Status != "ready" {
					b.Fatal(r.Status, e)
				}
				if len(seals) < 512 {
					seals = append(seals, sealed.Sub(start))
					reads = append(reads, time.Since(sealed))
				}
			}
			b.StopTimer()
			slices.Sort(seals)
			slices.Sort(reads)
			slices.Sort(intents)
			slices.Sort(barriers)
			b.ReportMetric(float64(intents[(95*len(intents)+99)/100-1].Microseconds())/1000, "intent-p95-ms")
			b.ReportMetric(float64(barriers[(95*len(barriers)+99)/100-1].Microseconds())/1000, "barrier-p95-ms")
			for _, q := range []int{50, 95} {
				at := (q*len(seals)+99)/100 - 1
				b.ReportMetric(float64(seals[at].Microseconds())/1000, fmt.Sprintf("seal-p%d-ms", q))
				b.ReportMetric(float64(reads[at].Microseconds())/1000, fmt.Sprintf("read-p%d-ms", q))
			}
		})
	}
}
