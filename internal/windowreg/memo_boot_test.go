package windowreg

import "testing"

func TestMemoBootRouteDefaultsToLegacy(t *testing.T) {
	if memoBootRoute != "legacy" || UseStandaloneMemoEntry() {
		t.Fatalf("默认必须保留旧路由：route=%q standalone=%v", memoBootRoute, UseStandaloneMemoEntry())
	}
}

func TestMemoWatchEpochIsPositiveAndMonotonic(t *testing.T) {
	a := NextMemoWatchEpoch()
	b := NextMemoWatchEpoch()
	if a == 0 || b <= a {
		t.Fatalf("代号必须递增且非零：%d, %d", a, b)
	}
}
