package windowgeom

import "testing"

func TestComputeInitial(t *testing.T) {
	area := Rect{Width: 1200, Height: 800}
	left := Rect{X: -1200, Width: 1200, Height: 800}
	saved := Rect{X: 10, Y: 20, Width: 500, Height: 400, Maximised: true}
	for _, tc := range []struct {
		name string
		in   InitialInput
		want Rect
		ok   bool
	}{
		{"first", InitialInput{Primary: area}, Rect{}, false},
		{"no primary", InitialInput{Cascade: 1}, Rect{}, false},
		{"cascade from center", InitialInput{Cascade: 2, DefaultW: 600, DefaultH: 400,
			Areas: []Rect{area}, Primary: area}, Rect{X: 356, Y: 256, Width: 600, Height: 400}, true},
		{"maximised", InitialInput{HasSaved: true, Saved: saved, Areas: []Rect{area}, Primary: area}, saved, true},
		{"cascade unmaximises", InitialInput{HasSaved: true, Saved: saved, Cascade: 1,
			Areas: []Rect{area}, Primary: area}, Rect{X: 38, Y: 48, Width: 500, Height: 400}, true},
		{"no screens clamps minima", InitialInput{HasSaved: true, Saved: saved, MinW: 650, MinH: 450},
			Rect{X: 10, Y: 20, Width: 650, Height: 450, Maximised: true}, true},
		{"negative origin display", InitialInput{HasSaved: true, Saved: left, Areas: []Rect{area, left}, Primary: area}, left, true},
		{"display unplugged", InitialInput{HasSaved: true, Saved: left, Areas: []Rect{area}, Primary: area}, area, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ComputeInitial(tc.in)
			if got != tc.want || ok != tc.ok {
				t.Fatalf("got (%+v, %v), want (%+v, %v)", got, ok, tc.want, tc.ok)
			}
		})
	}
}

func TestScreenAreasSignature(t *testing.T) {
	a := Rect{X: -800, Width: 800, Height: 600}
	b := Rect{Y: 30, Width: 1024, Height: 768}
	if ScreenAreasSignature(nil) != "" || ScreenAreasSignature([]Rect{a, b}) != "-800,0,800,600|0,30,1024,768" {
		t.Fatal("unexpected screen signature")
	}
	if ScreenAreasSignature([]Rect{a, b}) == ScreenAreasSignature([]Rect{b, a}) {
		t.Fatal("screen order was lost")
	}
}
