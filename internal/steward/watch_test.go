package steward

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLocalOnlyReportDedupRecoveryRevoke(t *testing.T) {
	f := setup(t)
	root := t.TempDir()
	file := filepath.Join(root, "check.json")
	write := func(value string) {
		if err := os.WriteFile(file, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"status":"bad","secret":"never-save-this"}`)
	x := f.ok(request{Op: "grant", Value: root, Scope: "read", Revision: f.snapshot().Revision})
	r := request{Op: "watch", Revision: x.Revision, Targets: []string{x.Grants[0].ID}, Value: "test", Scope: "report", Daily: true,
		At: f.now.Add(time.Minute).UnixMilli(), File: "../check.json", Field: "status", Expected: "ok"}
	if _, err := f.call("a", r); err == nil {
		t.Fatal("upwards report")
	}
	r.File = "check.json"
	x = f.ok(r)
	f.now = f.now.Add(2 * time.Minute)
	if err := f.s.sweep(); err != nil {
		t.Fatal(err)
	}
	y := f.snapshot()
	if len(y.Watches) != 1 || !y.Watches[0].Unread || !strings.Contains(y.Watches[0].Summary, "不符") {
		t.Fatal(y.Watches)
	}
	raw, _ := os.ReadFile(f.s.file)
	if strings.Contains(string(raw), "never-save-this") {
		t.Fatal("report leaked into journal")
	}
	f.ok(request{Op: "watch-read", Revision: y.Revision, ID: y.Watches[0].ID})
	f.s = New(f.d)
	f.now = f.now.AddDate(0, 0, 5)
	if err := f.s.sweep(); err != nil {
		t.Fatal(err)
	}
	y = f.snapshot()
	if y.Watches[0].Unread || y.Watches[0].At <= f.now.UnixMilli() {
		t.Fatal("repeated unchanged alert or stale cadence")
	}
	write(`{"status":"ok"}`)
	f.now = f.now.AddDate(0, 0, 1)
	if err := f.s.sweep(); err != nil {
		t.Fatal(err)
	}
	y = f.snapshot()
	if !y.Watches[0].Unread || y.Watches[0].Summary != "检查正常" {
		t.Fatal("recovery missing")
	}
	z := f.ok(request{Op: "revoke", Revision: y.Revision, ID: x.Grants[0].ID})
	if !z.Watches[0].Stopped || f.model.calls != 0 || len(f.s.leases) != 0 {
		t.Fatal("watch escalated or still active")
	}
}
func TestMissedReminderAndNoDuplicate(t *testing.T) {
	f := setup(t)
	x := f.snapshot()
	f.ok(request{Op: "watch", Value: "once", Scope: "reminder", Revision: x.Revision, At: f.now.Add(time.Minute).UnixMilli()})
	f.s = New(f.d)
	f.now = f.now.Add(2 * time.Hour)
	if err := f.s.sweep(); err != nil {
		t.Fatal(err)
	}
	y := f.snapshot()
	if !y.Watches[0].Stopped || !y.Watches[0].Unread {
		t.Fatal("missed due reminder")
	}
	if err := f.s.sweep(); err != nil {
		t.Fatal(err)
	}
	if y.Revision != f.snapshot().Revision || f.model.calls != 0 {
		t.Fatal("duplicate reminder")
	}
}
func TestNextLocalDST(t *testing.T) {
	loc, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Skip("time zone database unavailable")
	}
	spring := nextLocal(time.Date(2026, 3, 7, 14, 0, 0, 0, loc), 150)
	if spring.Day() != 8 || spring.Hour() != 3 || spring.Minute() != 0 {
		t.Fatal(spring)
	}
	first := nextLocal(time.Date(2026, 10, 31, 14, 0, 0, 0, loc), 90)
	second := nextLocal(first, 90)
	if first.Day() != 1 || first.Hour() != 1 || second.Day() != 2 || second.Hour() != 1 {
		t.Fatal(first, second)
	}
}
func TestToolRulesInvalidateAndNoFallback(t *testing.T) {
	f := setup(t)
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, ".cadt"), 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, ".cadt", "permissions.json")
	if err := os.WriteFile(file, []byte(`{"write":[]}`), 0600); err != nil {
		t.Fatal(err)
	}
	x := f.bind()
	x = f.ok(request{Op: "grant", Value: root, Scope: "edit", Revision: x.Revision})
	job := f.start(x.Grants[0].ID)
	if err := os.WriteFile(file, []byte(`{"write":["deny"]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.call("a", request{Op: "round", ID: job.TaskID}); err == nil || f.model.calls != 0 {
		t.Fatal("stale policy")
	}
}
func TestTemporaryBrowserDoesNotReuseProfile(t *testing.T) {
	f := setup(t)
	f.ok(request{Op: "browser", Value: "temporary", Revision: f.snapshot().Revision})
	a := f.ok(request{Op: "open", Target: "browser"}).Ticket
	ctx := context.WithValue(context.Background(), ownerKey{}, "a")
	if ClaimProfile(f.s, ctx, "tab", a.Profile) == "" || ClaimProfile(f.s, ctx, "another", a.Profile) != "" {
		t.Fatal("non-exclusive claim")
	}
	DropProfile(f.s, "tab", a.Profile)
	b := f.ok(request{Op: "open", Target: "browser"}).Ticket
	if a.Profile == b.Profile {
		t.Fatal("temporary profile reuse")
	}
}
