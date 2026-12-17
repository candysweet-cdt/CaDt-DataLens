package windowgeom

import "testing"

func TestSettingsGeometryIsIndependent(t *testing.T) {
	if key, c := RestoreKey("settings", "settings", 4); key != "settings" || c != 0 {
		t.Fatal(key, c)
	}
	if key := PersistKey("settings", "settings", false); key != "settings" {
		t.Fatal(key)
	}
	if key := PersistKey("settings", "other", true); key != "" {
		t.Fatal(key)
	}
}
