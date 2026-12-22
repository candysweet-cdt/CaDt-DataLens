package windowreg

import "testing"

func TestMemoBootRouteDefaultsToStandalone(t *testing.T) {
	if memoBootRoute != "standalone" || !UseStandaloneMemoEntry() {
		t.Fatalf("默认必须使用独立便签：route=%q standalone=%v", memoBootRoute, UseStandaloneMemoEntry())
	}
}

func TestMemoWatchEpochIsPositiveAndMonotonic(t *testing.T) {
	a := NextMemoWatchEpoch()
	b := NextMemoWatchEpoch()
	if a == 0 || b <= a {
		t.Fatalf("代号必须递增且非零：%d, %d", a, b)
	}
}
