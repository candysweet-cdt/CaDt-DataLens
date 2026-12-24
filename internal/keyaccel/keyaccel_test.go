package keyaccel

import "testing"

func TestNormalize(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"Ctrl+Alt+X", "Ctrl+Alt+X"},
		{" ctrl + alt + x ", "Ctrl+Alt+X"},
		{"Alt+Ctrl+Shift+F5", "Ctrl+Alt+Shift+F5"},
		{"control+shift+1", "Ctrl+Shift+1"},
		{"Win+Shift+S", "Shift+Super+S"},
		{"meta+alt+z", "Alt+Super+Z"},
		{"F1", "F1"},
		{"F24", "F24"},
		{"Ctrl++X", ""},
		{"X", ""},
		{"9", ""},
		{"Ctrl", ""},
		{"Ctrl+X+Y", ""},
		{"X+Ctrl", ""},
		{"Ctrl+F25", ""},
		{"Ctrl+Alt+Del", ""},
		{"", ""},
	} {
		if got := Normalize(tc.in); got != tc.want {
			t.Errorf("Normalize(%q) = %q，应为 %q", tc.in, got, tc.want)
		}
	}
}
