//go:build windows

package engine

import "testing"

func TestHostedPointerRequiresExactRootAndCore(t *testing.T) {
	a := appTarget{hwnd: 10, pid: 20, hosted: hostedWindow{core: 30, pid: 40}}
	for _, tc := range []struct {
		name         string
		root, hit    uintptr
		pid          uint32
		inCore, want bool
	}{
		{"native frame", 10, 10, 20, false, true},
		{"actual package surface", 10, 30, 40, true, true},
		{"package-owned control in surface", 10, 31, 40, true, true},
		{"foreign overlay", 99, 31, 40, true, false},
		{"same process outside surface", 10, 32, 40, false, false},
		{"foreign core child", 10, 31, 41, true, false},
		{"host inside foreign surface", 10, 31, 20, true, false},
		{"unknown hit", 10, 0, 40, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := a.matchesPointer(tc.root, tc.hit, tc.pid, tc.inCore); got != tc.want {
				t.Fatalf("allowed = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestHostedCoreMustBeUnique(t *testing.T) {
	for _, pid := range []uint32{40, 41} {
		s := uwpChildScan{host: 20}
		if !s.record(30, 40) || s.record(31, pid) || !s.conflict {
			t.Fatalf("accepted multiple core windows: %+v", s)
		}
	}
	s := uwpChildScan{host: 20}
	if s.record(10, 20) || !s.conflict {
		t.Fatalf("accepted unverified host as a package: %+v", s)
	}
}

func TestHostedEpochRejectsReuse(t *testing.T) {
	for _, hwnd := range []uintptr{10, 30} {
		events := windowEvents{valid: true, closed: map[uintptr]uint64{10: 1, 30: 2}}
		e := hostedEpoch{&events, 1, 2}
		if !e.matches(10, 30) {
			t.Fatal("fresh targets rejected")
		}
		events.closed[hwnd] = 3
		if e.matches(10, 30) {
			t.Fatal("accepted reused host or child handle")
		}
	}
}
