//go:build windows

package toolchain

import (
	"reflect"
	"testing"
)

func TestCadtToolchainDefinition(t *testing.T) {
	if got := candidateExes("cadt"); !reflect.DeepEqual(got, []string{"cadt"}) {
		t.Fatalf("candidateExes(cadt) = %#v", got)
	}
	if got := defaultVersionArgs("cadt"); !reflect.DeepEqual(got, []string{"capabilities"}) {
		t.Fatalf("defaultVersionArgs(cadt) = %#v", got)
	}
	t.Setenv("CADT_HOME", `D:\Tools\CaDt`)
	globs := toolchainGlobs("cadt")
	want := []string{
		`C:\Program Files\CaDt\cadt.exe`,
		`D:\Tools\CaDt\cadt.exe`,
		`D:\Tools\CaDt\bin\cadt.exe`,
	}
	for _, w := range want {
		found := false
		for _, g := range globs {
			if g == w {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("toolchainGlobs(cadt) missing %q: %#v", w, globs)
		}
	}
}
