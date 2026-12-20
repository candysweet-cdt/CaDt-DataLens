package secondinstance

import "testing"

func TestTraySecondInvocationOnlyShowsWindow(t *testing.T) {
	plan, err := DecideWithLaunch([]string{"--tray"}, t.TempDir(), "light", Deps{})
	if err != nil || plan.Kind != "show" || len(plan.Targets) != 0 {
		t.Fatal(plan, err)
	}
}
