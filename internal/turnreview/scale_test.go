package turnreview

import (
	"fmt"
	"slices"
	"testing"
	"time"
)

// A filled but bounded cross-session manifest is not represented by the small
// one-owner microbenchmark. No material from a real session is accessed.
func BenchmarkStoreWith50Sessions(b *testing.B) {
	for _, per := range []int{1, 100} {
		b.Run(fmt.Sprintf("%d_entries_each", per), func(b *testing.B) {
			s := New(b.TempDir())
			l, i, e := s.open()
			if e != nil {
				b.Fatal(e)
			}
			at := time.Now().UTC().UnixMilli()
			for n := 0; n < 50; n++ {
				sid := fmt.Sprint(n)
				own := key("scope-session", "scope", sid)
				i.Owners[own] = owner{High: int64(per), SessionTag: key("session-id", sid)}
				for j := 1; j <= per; j++ {
					i.Entries[key("turn", "scope", sid, fmt.Sprint(j))] = entry{Owner: own, Generation: int64(j), At: at, Status: "metadata"}
				}
			}
			if e = s.save(i); e != nil {
				b.Fatal(e)
			}
			l.Release()
			var seals, reads, intents, barriers []time.Duration
			b.ResetTimer()
			for j := 0; j < b.N; j++ {
				turn := fmt.Sprint(j)
				t0 := time.Now()
				epoch, e := s.Barrier("scope", "active")
				if e != nil {
					b.Fatal(e)
				}
				t1 := time.Now()
				if e := s.Pending("scope", "active", turn, int64(j+1), epoch); e != nil {
					b.Fatal(e)
				}
				start := time.Now()
				if len(intents) < 256 {
					intents = append(intents, start.Sub(t1))
					barriers = append(barriers, t1.Sub(t0))
				}
				r, e := s.Publish("scope", "active", turn, int64(j+1), []Record{created("op", "new\n")}, Policy{})
				if e != nil || r.Status != "ready" {
					b.Fatal(r.Status, e)
				}
				end := time.Now()
				_, e = s.Read("scope", "active", turn)
				if e != nil {
					b.Fatal(e)
				}
				if len(seals) < 256 {
					seals = append(seals, end.Sub(start))
					reads = append(reads, time.Since(end))
				}
			}
			b.StopTimer()
			slices.Sort(seals)
			slices.Sort(reads)
			slices.Sort(intents)
			slices.Sort(barriers)
			b.ReportMetric(float64(intents[(95*len(intents)+99)/100-1].Microseconds())/1000, "intent-p95-ms")
			b.ReportMetric(float64(barriers[(95*len(barriers)+99)/100-1].Microseconds())/1000, "barrier-p95-ms")
			idx := (95*len(seals)+99)/100 - 1
			b.ReportMetric(float64(seals[idx].Microseconds())/1000, "seal-p95-ms")
			b.ReportMetric(float64(reads[idx].Microseconds())/1000, "read-p95-ms")
		})
	}
}
