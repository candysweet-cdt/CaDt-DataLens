//go:build windows

package browser

import "testing"

// 可见浏览器名额（browserMaxInstances）的纯判定表：persist 不占名额、满额淘汰只在
// 「非持久 + 未挂进内容区」的实例里按最久未用挑一个。不创建 WebView2，只验证计数与挑选。
func TestBrowserCapacitySelection(t *testing.T) {
	newInst := func(id string, used int64, persist, attached bool) *browserInstance {
		inst := &browserInstance{id: id, persist: persist}
		inst.lastUsedMs.Store(used)
		inst.attached.Store(attached)
		return inst
	}
	withInstances := func(t *testing.T, list []*browserInstance) {
		t.Helper()
		browserMu.Lock()
		saved := browserInstances
		browserInstances = map[string]*browserInstance{}
		for _, inst := range list {
			browserInstances[inst.id] = inst
		}
		browserMu.Unlock()
		t.Cleanup(func() {
			browserMu.Lock()
			browserInstances = saved
			browserMu.Unlock()
		})
	}

	t.Run("persist 实例不占名额", func(t *testing.T) {
		list := []*browserInstance{
			newInst("a", 1, false, false),
			newInst("b", 2, true, false),
			newInst("c", 3, true, false),
			newInst("d", 4, true, false),
			newInst("e", 5, true, false),
		}
		withInstances(t, list)
		if n := browserVisibleCountLocked(); n != 1 {
			t.Fatalf("可见实例计数 = %d，期望 1（4 个 persist 不计入）", n)
		}
	})

	t.Run("满额淘汰最久未用的后台实例", func(t *testing.T) {
		list := []*browserInstance{
			newInst("attached", 1, false, true),
			newInst("stow-old", 10, false, false),
			newInst("stow-new", 30, false, false),
			newInst("persist-old", 5, true, false),
		}
		withInstances(t, list)
		victim := browserReclaimVictimLocked(10_000_000)
		if victim == nil || victim.id != "stow-old" {
			t.Fatalf("淘汰对象 = %v，期望 stow-old（最久未用且非持久）", victim)
		}
	})

	t.Run("宽限期内刚用过的后台实例不淘汰", func(t *testing.T) {
		withInstances(t, []*browserInstance{newInst("stow-fresh", 1_000_000, false, false)})
		// 距上次使用 60s < 宽限 120s：正在被 AI 使用的后台实例要留着
		if victim := browserReclaimVictimLocked(1_060_000); victim != nil {
			t.Fatalf("淘汰对象 = %s，期望 nil（在宽限期内）", victim.id)
		}
		// 超过宽限（120s）后可淘汰
		if victim := browserReclaimVictimLocked(1_120_000); victim == nil || victim.id != "stow-fresh" {
			t.Fatalf("淘汰对象 = %v，期望 stow-fresh（宽限已过）", victim)
		}
	})

	t.Run("宽限期内跳过、宽限外给最旧的那个", func(t *testing.T) {
		list := []*browserInstance{
			newInst("stow-recent", 1_000_000, false, false),
			newInst("stow-idle", 1000, false, false),
		}
		withInstances(t, list)
		victim := browserReclaimVictimLocked(1_030_000)
		if victim == nil || victim.id != "stow-idle" {
			t.Fatalf("淘汰对象 = %v，期望 stow-idle（最近的实例在宽限内跳过）", victim)
		}
	})

	t.Run("attached 计数只算非持久实例", func(t *testing.T) {
		list := []*browserInstance{
			newInst("a1", 1, false, true),
			newInst("a2", 1, false, true),
			newInst("p1", 1, true, true),
			newInst("b1", 1, false, false),
		}
		withInstances(t, list)
		if got := browserAttachedCountLocked(); got != 2 {
			t.Fatalf("attached 计数 = %d，期望 2（persist 实例不计）", got)
		}
	})

	t.Run("persist 再旧也不会被淘汰", func(t *testing.T) {
		withInstances(t, []*browserInstance{newInst("persist-old", 1, true, false)})
		if victim := browserReclaimVictimLocked(10_000_000); victim != nil {
			t.Fatalf("淘汰对象 = %s，期望 nil（persist 不可淘汰）", victim.id)
		}
	})

	t.Run("全在内容区打开时没有可回收对象", func(t *testing.T) {
		var list []*browserInstance
		for _, id := range []string{"a", "b", "c", "d"} {
			list = append(list, newInst(id, 1, false, true))
		}
		withInstances(t, list)
		if victim := browserReclaimVictimLocked(10_000_000); victim != nil {
			t.Fatalf("淘汰对象 = %s，期望 nil（attached 不可回收）", victim.id)
		}
	})

	t.Run("setPlace 同步 attached 标记", func(t *testing.T) {
		inst := &browserInstance{}
		inst.setPlace(browserPlaceAttached)
		if !inst.attached.Load() || inst.place != browserPlaceAttached {
			t.Fatalf("attached 后 place=%q attached=%v", inst.place, inst.attached.Load())
		}
		inst.setPlace(browserPlaceStowed)
		if inst.attached.Load() || inst.place != browserPlaceStowed {
			t.Fatalf("stowed 后 place=%q attached=%v", inst.place, inst.attached.Load())
		}
	})
}
