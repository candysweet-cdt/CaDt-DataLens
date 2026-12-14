//go:build windows

package isolation

import (
	"golang.org/x/sys/windows"
	"path/filepath"
	"testing"
)

func TestWindowsSharingViolation(t *testing.T) {
	m, d := fixture(t)
	write(t, d, "x", "original")
	i := add(t, m, d)
	write(t, i.Path, "x", "draft")
	p := preview(t, m, d, i)
	path, e := windows.UTF16PtrFromString(filepath.Join(d, "x"))
	if e != nil {
		t.Fatal(e)
	}
	h, e := windows.CreateFile(path, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, 0, 0)
	if e != nil {
		t.Fatal(e)
	}
	r, err := m.Apply(d, i.Name, p.PlanID, []string{"x"})
	windows.CloseHandle(h)
	if err != nil || r.Applied != 0 || r.Files[0].Status != "failed" {
		t.Fatal(r, err)
	}
	readBack(t, d, "x", "original")
	readBack(t, i.Path, "x", "draft")
	apply(t, m, d, i, preview(t, m, d, i), "x")
	readBack(t, d, "x", "draft")
}
