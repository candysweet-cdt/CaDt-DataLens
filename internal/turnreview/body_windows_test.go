//go:build windows

package turnreview

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

func TestWindowsPrivateBodyAndPinnedView(t *testing.T) {
	s, _ := clockStore(t)
	const marker = "PRIVATE-LOCAL-WORKSPACE-TEXT-72ad000"
	p := Policy{History: true}
	pub(t, s, "w", "s", "1", 1, p, created("a", marker+"!"))
	raw, e := os.ReadFile(s.body(key("turn", "w", "s", "1")))
	if e != nil {
		t.Fatal(e)
	}
	if bytes.Contains(raw, []byte(marker)) || !bytes.HasPrefix(raw, []byte("TRW1")) {
		t.Fatal("raw source or unexpected representation on disk")
	}
	if _, e = decodeBody(append([]byte("TRP1"), []byte(marker)...)); e == nil {
		t.Fatal("must not accept plaintext on Windows")
	}
	if e = s.Pin("w", "s", "1", true); e != nil {
		t.Fatal(e)
	}
	r := read(t, s, "w", "s", "1", "ready")
	if !r.Pinned || r.Records[0].After != marker+"!" {
		t.Fatal("pin/reload did not preserve source")
	}
	if e = s.Configure("w", "s", Policy{}); e != nil {
		t.Fatal(e)
	}
	r = read(t, s, "w", "s", "1", "ready")
	if r.Pinned {
		t.Fatal("latest-mode pin survived")
	}
	for _, name := range []string{".body-stage", ".index-stage"} {
		if _, e = os.Stat(s.path(name)); !os.IsNotExist(e) {
			t.Fatal("staging file after commit", name, e)
		}
	}
	b, e := os.ReadFile(s.path("receipts.index"))
	if e != nil || strings.Contains(string(b), marker) {
		t.Fatal("metadata leaked source")
	}
}
