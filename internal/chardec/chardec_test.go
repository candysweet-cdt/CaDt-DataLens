package chardec

import "testing"

func TestLooksBinary(t *testing.T) {
	cases := []struct {
		name string
		raw  []byte
		want bool
	}{
		{"text", []byte("hello\nworld\r\n\t中文"), false},
		{"nul", []byte("abc\x00def"), true},
		{"few-controls", []byte{0x1B, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'}, false},
		{"mostly-controls", []byte{0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 'a', 'b'}, true},
		{"empty", nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := LooksBinary(tc.raw); got != tc.want {
				t.Fatalf("LooksBinary(%q) = %v, want %v", tc.raw, got, tc.want)
			}
		})
	}
}
