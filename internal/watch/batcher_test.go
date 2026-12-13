package watch

import (
	"reflect"
	"sync"
	"testing"
	"time"
)

// batcherRig 合并器测试台：flush 只记批次；block 非 nil 时每批发完前等它关闭，
// 模拟界面线程反压把发射方挡住。
type batcherRig struct {
	mu          sync.Mutex
	quiet       bool
	block       chan struct{}
	batches     []watchBatch
	inFlight    int
	maxInFlight int
}

func (r *batcherRig) build(window time.Duration, maxPaths int) *eventBatcher {
	b := newEventBatcher(func(batch watchBatch) {
		r.mu.Lock()
		r.inFlight++
		r.maxInFlight = max(r.maxInFlight, r.inFlight)
		block := r.block
		r.mu.Unlock()
		if block != nil {
			<-block
		}
		r.mu.Lock()
		r.inFlight--
		r.batches = append(r.batches, batch)
		r.mu.Unlock()
	})
	b.window = window
	b.maxPaths = maxPaths
	b.isQuiet = func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.quiet
	}
	return b
}

func (r *batcherRig) setQuiet(quiet bool) {
	r.mu.Lock()
	r.quiet = quiet
	r.mu.Unlock()
}

func (r *batcherRig) setBlock(block chan struct{}) {
	r.mu.Lock()
	r.block = block
	r.mu.Unlock()
}

func (r *batcherRig) snapshot() []watchBatch {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]watchBatch(nil), r.batches...)
}

func (r *batcherRig) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.batches)
}

func (r *batcherRig) peakInFlight() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.maxInFlight
}

// waitUntil 轮询等待条件成立（合并器用真实定时器，窗口取几十毫秒）。
func waitUntil(timeout time.Duration, cond func() bool) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return true
		}
		time.Sleep(time.Millisecond)
	}
	return cond()
}

func present(paths ...string) []watchEvent {
	events := make([]watchEvent, 0, len(paths))
	for _, p := range paths {
		events = append(events, watchEvent{Path: p})
	}
	return events
}

func removed(paths ...string) []watchEvent {
	events := make([]watchEvent, 0, len(paths))
	for _, p := range paths {
		events = append(events, watchEvent{Path: p, Removed: true})
	}
	return events
}

// 零星事件不走合并窗口：保存一个文件，文件树照旧立刻刷新。
func TestEventBatcherIsolatedEventEmitsWithoutWaitingWindow(t *testing.T) {
	rig := &batcherRig{}
	b := rig.build(2*time.Second, 100) // 窗口故意取很大：等窗口就一定超时
	defer b.stop()

	b.add(present("a.txt"), false)
	if !waitUntil(time.Second, func() bool { return rig.count() == 1 }) {
		t.Fatal("零星事件应即时发出，不该等合并窗口")
	}
	got := rig.snapshot()[0]
	if !reflect.DeepEqual(got.Paths, []string{"a.txt"}) || !reflect.DeepEqual(got.Present, []string{"a.txt"}) {
		t.Fatalf("unexpected batch: %#v", got)
	}
	if got.Removed == nil || got.Present == nil {
		t.Fatal("Removed / Present 应为空数组而不是 nil（载荷形状与合并前一致）")
	}
}

// 洪峰：窗口内来的合成一条，路径不丢、一批之内不重复、按首次出现顺序。
func TestEventBatcherCoalescesFlood(t *testing.T) {
	const window = 30 * time.Millisecond
	const rounds = 3000
	rig := &batcherRig{}
	b := rig.build(window, 100000)
	defer b.stop()

	var want []string
	start := time.Now()
	for i := 0; i < rounds; i++ {
		path := "pkg" + string(rune('a'+i%26)) + "/file" + string(rune('a'+i/676%26)) + string(rune('a'+i/26%26)) + string(rune('a'+i%26)) + ".txt"
		want = append(want, path)
		// 每个文件连着来三条（ADDED + 两次 MODIFIED），同一路径只该发一次
		b.add(present(path), false)
		b.add(present(path), false)
		b.add(present(path), false)
		if i%500 == 499 {
			time.Sleep(5 * time.Millisecond) // 让洪峰跨过几个合并窗口
		}
	}
	if !waitUntil(2*time.Second, func() bool {
		seen := map[string]bool{}
		for _, batch := range rig.snapshot() {
			for _, p := range batch.Paths {
				seen[p] = true
			}
		}
		return len(seen) == len(want)
	}) {
		t.Fatal("洪峰结束后仍有路径没发出来")
	}
	took := time.Since(start)

	batches := rig.snapshot()
	if len(batches) < 2 {
		t.Fatalf("洪峰应被合并成少数几批，实际 %d 批", len(batches))
	}
	// 9000 次 add 跨越 took：不合并就是 9000 批；合并后每窗口至多一条（留 3 批调度余量）
	if limit := int(took/window) + 3; len(batches) > limit {
		t.Fatalf("洪峰应合并为每窗口一条：took=%v 实际 %d 批（上限 %d）", took, len(batches), limit)
	}
	// 契约是「一批之内不重复」：同一路径的两条通知恰好落在窗口边界两侧时，会在相邻
	// 两批里各出现一次（消费端都按路径幂等）。所以拼起来后去掉相邻重复应恰好还原 want。
	var got []string
	for _, batch := range batches {
		inBatch := map[string]bool{}
		if len(batch.Present) != len(batch.Paths) {
			t.Fatalf("纯新增批次里 Present 应与 Paths 等长: %#v", batch)
		}
		for _, p := range batch.Paths {
			if inBatch[p] {
				t.Fatalf("同一批内路径重复: %s", p)
			}
			inBatch[p] = true
			if len(got) == 0 || got[len(got)-1] != p {
				got = append(got, p)
			}
		}
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("路径丢失或乱序：got %d paths, want %d", len(got), len(want))
	}
}

// merge 把若干批按发射顺序拼回三张清单（首批是否单独成批取决于定时器调度，不是本测试关心的）。
func merge(batches []watchBatch) (paths, removedPaths, present []string) {
	for _, batch := range batches {
		paths = append(paths, batch.Paths...)
		removedPaths = append(removedPaths, batch.Removed...)
		present = append(present, batch.Present...)
	}
	return paths, removedPaths, present
}

// 同一路径在一个窗口里删了又建（或建了又删）只算最终那次，两组互斥。
func TestEventBatcherKeepsFinalStatePerPath(t *testing.T) {
	rig := &batcherRig{}
	b := rig.build(2*time.Second, 100)

	b.add(removed("gone-then-back.txt"), false)
	b.add(present("gone-then-back.txt"), false)
	b.add(present("here-then-gone.txt"), false)
	b.add(removed("here-then-gone.txt"), false)
	b.add(removed("gone.txt"), false)
	b.add(present("here.txt"), false)
	b.stop()

	paths, removedPaths, present := merge(rig.snapshot())
	if !reflect.DeepEqual(paths, []string{"gone-then-back.txt", "here-then-gone.txt", "gone.txt", "here.txt"}) {
		t.Fatalf("Paths 应为首次出现顺序且不重复: %v", paths)
	}
	if !reflect.DeepEqual(removedPaths, []string{"here-then-gone.txt", "gone.txt"}) {
		t.Fatalf("Removed 应只含最终消失的路径: %v", removedPaths)
	}
	if !reflect.DeepEqual(present, []string{"gone-then-back.txt", "here.txt"}) {
		t.Fatalf("Present 应只含最终出现的路径: %v", present)
	}
}

// 静默门按读出时刻逐批判定：静默期读出的删除不计，同批里静默前读出的删除照计；
// 判定不看发射时刻（发射时已经进入静默期也不能把之前读出的删除放过）。
func TestEventBatcherQuietGateUsesReadTime(t *testing.T) {
	rig := &batcherRig{}
	b := rig.build(2*time.Second, 100)

	rig.setQuiet(true)
	b.add(removed("plugin/old-a.js"), false) // 静默期读出：不计
	rig.setQuiet(false)
	b.add(removed("user-deleted.txt"), false) // 静默开始前一刻读出：照计
	rig.setQuiet(true)
	b.add(present("plugin/old-a.js"), false) // 静默期里的「出现」也不该把它抵掉或收进 Present
	b.add(present("user-deleted.txt"), false)
	rig.setQuiet(false) // 发射时静默已结束：不得把静默期读出的删除翻出来算
	b.stop()

	paths, removedPaths, present := merge(rig.snapshot())
	if !reflect.DeepEqual(paths, []string{"plugin/old-a.js", "user-deleted.txt"}) {
		t.Fatalf("静默期的路径仍要进 Paths（界面要刷新）: %v", paths)
	}
	if !reflect.DeepEqual(removedPaths, []string{"user-deleted.txt"}) {
		t.Fatalf("只有非静默期读出的删除才计数: %v", removedPaths)
	}
	// user-deleted.txt 先以非静默身份记为删除，之后静默期的「出现」不改变它的身份
	if len(present) != 0 {
		t.Fatalf("静默期读出的路径不该进 Present: %v", present)
	}
}

// 界面反压：上一条压着没发完时再来的一律攒着，绝不并发发第二条（保序）。
func TestEventBatcherSerializesEmitsUnderBackpressure(t *testing.T) {
	rig := &batcherRig{}
	block := make(chan struct{})
	rig.setBlock(block)
	b := rig.build(30*time.Millisecond, 100)

	b.add(present("first.txt"), false)
	if !waitUntil(time.Second, func() bool { return rig.peakInFlight() == 1 }) {
		t.Fatal("首批应已进入发射")
	}
	// 首批卡着的时候又来两批通知：过了窗口（30ms）也不能并发发
	b.add(present("second.txt"), false)
	b.add(present("third.txt"), false)
	time.Sleep(100 * time.Millisecond)
	if rig.count() != 0 {
		t.Fatalf("首批还没发完不该有已完成的批次，实际 %d", rig.count())
	}
	close(block)

	if !waitUntil(time.Second, func() bool { return rig.count() == 2 }) {
		t.Fatalf("反压解除后应补发第二批，实际 %d 批", rig.count())
	}
	b.stop()
	batches := rig.snapshot()
	if !reflect.DeepEqual(batches[0].Paths, []string{"first.txt"}) ||
		!reflect.DeepEqual(batches[1].Paths, []string{"second.txt", "third.txt"}) {
		t.Fatalf("批次应保序且不丢: %#v", batches)
	}
	if rig.peakInFlight() != 1 {
		t.Fatalf("同一时刻最多一条在发射，实际峰值 %d", rig.peakInFlight())
	}
}

// 泄压：界面长时间不响应、合并器攒满时先丢「出现」类并标 overflow，「消失」类保留。
func TestEventBatcherPressureValveKeepsRemovals(t *testing.T) {
	rig := &batcherRig{}
	block := make(chan struct{})
	rig.setBlock(block)
	b := rig.build(30*time.Millisecond, 8)

	b.add(present("first.txt"), false) // 卡在发射里
	if !waitUntil(time.Second, func() bool { return rig.peakInFlight() == 1 }) {
		t.Fatal("首批应已进入发射")
	}
	for i := 0; i < 20; i++ {
		b.add(present("flood-"+string(rune('a'+i))+".txt"), false)
	}
	b.add(removed("deleted-a.txt"), false)
	b.add(removed("deleted-b.txt"), false)
	for i := 0; i < 20; i++ {
		b.add(present("more-"+string(rune('a'+i))+".txt"), false)
	}
	close(block)
	b.stop()

	var paths, removedPaths []string
	overflowSeen := false
	for _, batch := range rig.snapshot() {
		paths = append(paths, batch.Paths...)
		removedPaths = append(removedPaths, batch.Removed...)
		overflowSeen = overflowSeen || batch.Overflow
		if len(batch.Paths) > 8 {
			t.Fatalf("单批路径数不应超过上限: %d", len(batch.Paths))
		}
	}
	if !overflowSeen {
		t.Fatal("泄压丢过路径，必须标 overflow 让前端全量刷新")
	}
	if !reflect.DeepEqual(removedPaths, []string{"deleted-a.txt", "deleted-b.txt"}) {
		t.Fatalf("泄压时应保留「消失」类路径: %v", removedPaths)
	}
	for _, p := range paths {
		if len(p) >= 5 && p[:5] == "flood" {
			t.Fatalf("泄压前的「出现」类路径应已丢弃，实际发出来了: %v", paths)
		}
	}
}

// 停止监听时把窗口里还没发的补发出去，之后再来的一律丢弃。
func TestEventBatcherStopFlushesPendingThenDrops(t *testing.T) {
	rig := &batcherRig{}
	b := rig.build(2*time.Second, 100)

	b.add(present("first.txt"), false)
	if !waitUntil(time.Second, func() bool { return rig.count() == 1 }) {
		t.Fatal("首批应已发出")
	}
	b.add(present("last.txt"), false) // 窗口内：还攒着
	b.stop()
	if rig.count() != 2 || !reflect.DeepEqual(rig.snapshot()[1].Paths, []string{"last.txt"}) {
		t.Fatalf("stop 应补发窗口里攒下的一批: %#v", rig.snapshot())
	}

	b.add(present("after-stop.txt"), false)
	b.add(nil, true)
	if waitUntil(60*time.Millisecond, func() bool { return rig.count() != 2 }) {
		t.Fatalf("stop 之后不应再发射: %#v", rig.snapshot())
	}
}

// 只有溢出、没有路径：也要发一条（前端靠它全量刷新）。
func TestEventBatcherOverflowOnlyBatch(t *testing.T) {
	rig := &batcherRig{}
	b := rig.build(2*time.Second, 100)

	b.add(nil, true)
	if !waitUntil(time.Second, func() bool { return rig.count() == 1 }) {
		t.Fatal("溢出批次应即时发出")
	}
	got := rig.snapshot()[0]
	if !got.Overflow || len(got.Paths) != 0 || got.Paths == nil {
		t.Fatalf("溢出批次应 Overflow=true 且 Paths 为空数组: %#v", got)
	}
	b.stop()
}

func TestWithoutWorktreeEvents(t *testing.T) {
	cases := []struct {
		name string
		in   []watchEvent
		want []string
	}{
		{"无 worktree 事件原样返回", present("src/a.ts", ".cadt/logs/x.jsonl"), []string{"src/a.ts", ".cadt/logs/x.jsonl"}},
		{"滤掉 worktree 子树", present("src/a.ts", ".cadt/worktree/s1/src/a.ts", ".cadt\\Worktree\\s2\\b.ts", "src/b.ts"), []string{"src/a.ts", "src/b.ts"}},
		{"全是 worktree 事件", removed(".cadt/worktree/s1/gone.ts"), []string{}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := withoutWorktreeEvents(c.in)
			paths := []string{}
			for _, e := range got {
				paths = append(paths, e.Path)
			}
			if !reflect.DeepEqual(paths, c.want) {
				t.Fatalf("got %v, want %v", paths, c.want)
			}
		})
	}
}
