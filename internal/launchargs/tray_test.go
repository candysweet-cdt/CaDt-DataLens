package launchargs

import "testing"

func TestTraySingleOnly(t *testing.T) {
	if err := ValidateGUIFlags([]string{"--tray"}); err != nil {
		t.Fatal(err)
	}
	for _, a := range [][]string{{"--tray", "file.md"}, {"--tray", "--quit"}, {"--light", "--tray"}, {"--tray=true"}, {"--tray", "--tray"}} {
		if err := ValidateGUIFlags(a); err == nil {
			t.Fatalf("accepted %q", a)
		}
	}
}
