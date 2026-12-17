//go:build windows

package engine

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

func TestRelativeShotClampedCropEndpoints(t *testing.T) {
	for _, tt := range []struct {
		g    shotGeometry
		p    screenPoint
		want screenPoint
	}{
		{shotGeometry{w: 1599, h: 901, left: -2200, top: -82}, screenPoint{0, 0}, screenPoint{-2200, -82}},
		{shotGeometry{w: 1599, h: 901, left: -2200, top: -82}, screenPoint{999, 999}, screenPoint{-602, 818}},
		{shotGeometry{w: 1501, h: 1251, left: -790, top: -742}, screenPoint{500, 500}, screenPoint{-39, -116}},
		{shotGeometry{w: 1, h: 1, left: 500, top: -60}, screenPoint{999, 999}, screenPoint{500, -60}},
	} {
		got, err := relativeToScreen(tt.g, tt.p)
		if got != tt.want || err != nil {
			t.Errorf("relativeToScreen(%+v, %+v) = %+v, %v; want %+v", tt.g, tt.p, got, err, tt.want)
		}
	}
	for _, g := range []shotGeometry{{w: 0, h: 1}, {w: 10, h: 2, left: math.MaxInt32 - 1}} {
		if _, err := relativeToScreen(g, screenPoint{}); !errors.Is(err, errRelativeShot) {
			t.Errorf("accepted invalid crop %+v: %v", g, err)
		}
	}
}

func TestRelativeShotPointGrammar(t *testing.T) {
	ref := "s" + strings.Repeat("A", 26)
	valid := map[string]any{"relative_loc": []any{json.Number("999"), 0.0}, "shot_ref": ref}
	token, got, err := relativePointArgs(valid)
	if token != ref || got != (screenPoint{x: 999}) || err != nil {
		t.Fatalf("relativePointArgs = %q, %+v, %v", token, got, err)
	}
	for _, args := range []map[string]any{
		{"relative_loc": []any{0, 0}},
		{"shot_ref": ref},
		{"shot_ref": 3, "relative_loc": []any{0, 0}},
		{"shot_ref": ref, "relative_loc": "[2,3]"},
		{"shot_ref": ref, "relative_loc": []any{0, 0, 0}},
		{"shot_ref": ref, "relative_loc": []any{"0", 0}},
		{"shot_ref": ref, "relative_loc": []any{-1, 0}},
		{"shot_ref": ref, "relative_loc": []any{1000, 0}},
		{"shot_ref": ref, "relative_loc": []any{4294967296, 0}},
		{"shot_ref": ref, "relative_loc": []any{json.Number("9223372036854775808"), 0}},
		{"shot_ref": ref, "relative_loc": []any{0.2, 0}},
		{"shot_ref": ref, "relative_loc": []any{0, false}},
	} {
		if _, _, err := relativePointArgs(args); err == nil {
			t.Errorf("accepted invalid arguments: %#v", args)
		}
	}
	for _, key := range []string{"loc", "x", "y", "ref", "label", "image_loc", "image_size", "shot", "query", "protected", "secret"} {
		conflict := map[string]any{"shot_ref": ref, "relative_loc": []any{0, 0}, key: nil}
		if _, _, err := relativePointArgs(conflict); err == nil {
			t.Errorf("accepted conflicting field %q", key)
		}
	}
}

func TestRelativeShotBoundToOwnerWindowAndTime(t *testing.T) {
	f := targetFrame{events: &windowEvents{}, window: windowInfo{HWND: 7}, owner: "owner-A", activity: targetActivity{known: true}, dpi: 144}
	var a, b shotBook
	g := a.add(100, 100, -7, 0, 7, f)
	other := b.add(100, 100, -7, 0, 7, f)
	if !validShotRef(g.ref) || !validShotRef(other.ref) || g.ref == other.ref || !strings.Contains(g.note(), "shot_ref="+g.ref) {
		t.Fatal("token not fresh and independent")
	}
	_, got, err := a.relativePoint(g.ref, f.owner, screenPoint{999, 999}, g.at.Add(relativeShotLifetime-time.Millisecond))
	if got != (screenPoint{92, 99}) || err != nil {
		t.Fatalf("valid fresh capture: %+v, %v", got, err)
	}
	for _, tt := range []struct {
		book  *shotBook
		owner string
		now   time.Time
	}{
		{&a, "owner-B", g.at},
		{&b, f.owner, g.at},
		{&a, f.owner, g.at.Add(relativeShotLifetime)},
	} {
		if _, _, err := tt.book.relativePoint(g.ref, tt.owner, screenPoint{}, tt.now); !errors.Is(err, errRelativeShot) {
			t.Errorf("wrong owner/book or expired accepted: %v", err)
		}
	}
	for _, h := range []uintptr{0, 8} {
		if got := a.add(100, 100, 0, 0, h, f); got.ref != "" {
			t.Errorf("minted a token for unbound window %d", h)
		}
	}
	f.dpi = 0
	if a.add(100, 100, 0, 0, 7, f).ref != "" {
		t.Fatal("minted a token for a window with unknown DPI")
	}
	a.add(100, 100, 0, 0, 7)
	if _, _, err := a.relativePoint(g.ref, "owner-A", screenPoint{}, g.at); !errors.Is(err, errRelativeShot) {
		t.Fatal("evicted shot remained usable")
	}
	if _, ok := a.get(0); !ok {
		t.Fatal("legacy latest-shot behavior changed")
	}
}

func TestTargetActivityRequiresFreshObservationAndDoesNotRebase(t *testing.T) {
	a := targetActivity{stamp: 42, known: true}
	if a.check(42, nil) != nil {
		t.Fatal("unchanged activity rejected")
	}
	for _, err := range []error{a.check(43, nil), a.check(0, errors.New("unavailable")), (targetActivity{}).check(0, nil)} {
		if !errors.Is(err, errTargetActivity) {
			t.Fatalf("missing/untrusted stamp should fail closed: %v", err)
		}
	}
	if a.check(43, nil) == nil || (targetActivity{stamp: 43, known: true}).check(43, nil) != nil {
		t.Fatal("old frame silently rebased, or fresh observation did not clear invalidation")
	}
	refusal := errResult(errTargetActivity.Error())
	for _, tt := range []struct {
		name string
		sent bool
		want string
	}{{"Click", false, stateNotSent}, {"Type", true, stateUnknown}, {"Batch", false, stateNotSent}} {
		if state, code := outcomeOf(tt.name, nil, refusal, tt.sent); state != tt.want || code != "target_changed" {
			t.Errorf("outcomeOf(%s, sent=%v) = %s, %s", tt.name, tt.sent, state, code)
		}
	}
	if !(batchUsesObservations([]batchStep{{query: "Name"}, {ref: "e42"}}) &&
		batchUsesObservations([]batchStep{{query: "Name", guard: "e42"}})) ||
		batchUsesObservations([]batchStep{{query: "Name"}, {ref: "$local"}}) {
		t.Fatal("admission should apply to prior observations, not same-batch query/bind")
	}
}
