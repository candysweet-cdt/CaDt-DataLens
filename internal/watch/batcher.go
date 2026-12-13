// batcher.go：文件通知的合并发射。
//
// 内核每读出一批就原样推一条事件，日常没问题；批量建文件（git clone / 依赖安装 / 解压）
// 时实测每秒 6000~7500 条、每条只带 1 个路径。Wails v3 的事件队列只有 64 格，满了就
// 反压发射方 goroutine（webview_window.go 的 enqueueEventJS）：界面线程一忙（整树重绘、
// 终端刷屏），监听 goroutine 就卡在 emit 上，没人去读内核缓冲，64 KiB 缓冲随即溢出，
// 前端被迫整树重建——重建又是最重的界面操作，恶性循环（2026-12-13 内置终端 git clone
// 时文件树卡死 / 加载不出来的根因）。
//
// 所以发射前按时间窗合并：距上一条超过窗口的零星事件即时发出（日常保存文件零延迟），
// 窗口内再来的一律攒着，到窗口末尾合成一条。发射一律走定时器 goroutine，读内核的
// goroutine 从此不在 emit 上等待——界面再卡，内核缓冲也始终有人读。
//
// 破坏防护的两条口径原样保留：同一批里 OLD_NAME 紧跟 NEW_NAME 的配对判定在上游
// parseNotifyBuffer 已做完；静默门按**读出时刻**逐批判定（quietActive）——一批最多在
// 合并器里待一个窗口，改按发射时刻判会把静默开始前一个窗口内的删除放过、静默期里的删除算进去。
package watch

import (
	"sync"
	"time"
)

const (
	// watchBatchWindow 合并窗口：洪峰期同一路监听最多每 100ms 发一条。
	watchBatchWindow = 100 * time.Millisecond
	// watchBatchMaxPaths 单条载荷的路径上限。界面线程长时间不响应时发射方被反压挡住，
	// 合并器只能一直攒；触顶先丢「出现 / 修改」类路径并标 overflow（前端就地全量刷新），
	// 不让载荷无界增长。「消失」类路径是破坏防护的计数依据，排在最后才丢。
	watchBatchMaxPaths = 4096
)

// 路径在合并窗口内的最终状态。
const (
	pathNone    byte = iota // 没见过（map 零值）
	pathRemoved             // 窗口内最后一次非静默观测是「消失」
	pathPresent             // 窗口内最后一次非静默观测是「出现 / 修改」
	pathQuiet               // 只在静默期里见过：进 paths（界面要刷新），不进破坏判定的两个分组
)

// watchBatch 合并后的一批通知，直接对应事件载荷里的路径分组。
// Removed 与 Present 互斥：同一路径在一个窗口里删了又建，只算最终那次。
type watchBatch struct {
	Paths    []string // 窗口内出现过的全部路径（首次出现的顺序）
	Removed  []string // 最终状态是「消失」的路径
	Present  []string // 最终状态是「出现 / 修改」的路径
	Overflow bool     // 内核丢了事件，或合并器泄压丢了路径：前端应全量刷新
}

// eventBatcher 一路监听的合并器：读内核的 goroutine 只调 add，发射由定时器 goroutine 做。
// 同一时刻最多一条在发射，先攒的先发。
type eventBatcher struct {
	window   time.Duration
	maxPaths int
	flush    func(watchBatch)
	now      func() time.Time
	isQuiet  func() bool

	// cond 在一条发射结束时唤醒 stop（它要等在飞的那条发完再收尾）。
	cond      *sync.Cond
	mu        sync.Mutex
	order     []string        // 路径首次出现的顺序
	state     map[string]byte // 路径 → 最终状态
	overflow  bool
	saturated bool // 已泄压：发射出去之前不再收「出现 / 修改」类路径
	lastFlush time.Time
	timer     *time.Timer
	pending   bool // 窗口里有待发的内容（路径，或没有路径的溢出标记）
	emitting  bool
	stopped   bool
}

// newEventBatcher 构造合并器；flush 在定时器 goroutine（或 stop 的调用方）上执行。
func newEventBatcher(flush func(watchBatch)) *eventBatcher {
	b := &eventBatcher{
		window:   watchBatchWindow,
		maxPaths: watchBatchMaxPaths,
		flush:    flush,
		now:      time.Now,
		isQuiet:  quietActive,
		state:    map[string]byte{},
	}
	b.cond = sync.NewCond(&b.mu)
	return b
}

// add 并入一批内核通知。只在监听 goroutine 上调用，不等待发射。
func (b *eventBatcher) add(events []watchEvent, overflow bool) {
	if len(events) == 0 && !overflow {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped {
		return
	}
	quiet := b.isQuiet()
	for _, e := range events {
		state, seen := b.state[e.Path]
		switch {
		case quiet:
			// 静默期读出的只记「出现过」；已经以非静默身份记过的路径保持原状态
			if seen || b.saturated {
				continue
			}
			state = pathQuiet
		case e.Removed:
			state = pathRemoved
		default:
			if b.saturated {
				continue
			}
			state = pathPresent
		}
		if !seen {
			b.order = append(b.order, e.Path)
		}
		b.state[e.Path] = state
		b.pending = true
	}
	if overflow {
		b.overflow = true
		b.pending = true
	}
	if !b.pending {
		// 整批都被略过（已泄压时来的「出现」类、静默期里已记过的路径）：没有新内容
		return
	}
	switch {
	case b.emitting:
		// 上一条还压着没发完：不排第二条（保序），泄压等它发完
		b.relieveLocked()
	case b.timer != nil:
		// 已排了下一轮：洪峰期只攒不抢，到窗口末尾合成一条
	default:
		// 零星事件（距上一条已超过窗口）不等窗口立刻发；攒满了同样不等
		wait := max(b.window-b.now().Sub(b.lastFlush), 0)
		if len(b.state) >= b.maxPaths {
			wait = 0
		}
		b.timer = time.AfterFunc(wait, b.onTimer)
	}
}

// stop 停掉补发定时器，并把窗口里还没发的照样发出去：换根前的最后一批改动不能丢。
// 之后的 add 一律丢弃。
func (b *eventBatcher) stop() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped {
		return
	}
	for b.emitting {
		b.cond.Wait()
	}
	b.stopped = true
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	if b.pending {
		b.emitLocked()
	}
}

// onTimer 定时器 goroutine：窗口到点，把攒下的发出去。
func (b *eventBatcher) onTimer() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.timer = nil
	if b.stopped || b.emitting || !b.pending {
		// 正在发射：那条发完的收尾会按剩余内容重新排定时器，这里不抢
		return
	}
	b.emitLocked()
}

// emitLocked 发出窗口里攒下的内容。调用方持锁。发射期间解锁——flush 可能被界面线程
// 反压挡住几百毫秒，不能让读内核的 goroutine 跟着卡——发完重新上锁收尾。
func (b *eventBatcher) emitLocked() {
	batch := b.takeLocked()
	b.emitting = true
	b.lastFlush = b.now()
	b.mu.Unlock()
	b.flush(batch)
	b.mu.Lock()
	b.emitting = false
	b.lastFlush = b.now()
	b.cond.Broadcast()
	if b.stopped || !b.pending || b.timer != nil {
		// 没有剩余，或发射期间读循环已经排好了下一轮：不重复排
		return
	}
	// 被反压拖得超过一个窗口就立刻接着发，否则到窗口末尾再发
	b.timer = time.AfterFunc(max(b.window-b.now().Sub(b.lastFlush), 0), b.onTimer)
}

// takeLocked 取走窗口里攒下的全部内容（调用方持锁）。
func (b *eventBatcher) takeLocked() watchBatch {
	batch := watchBatch{
		Paths:   make([]string, 0, len(b.order)),
		Removed: []string{},
		Present: []string{},
		// overflow 是「不知道丢了什么」：内核丢事件与合并器泄压对前端是同一回事
		Overflow: b.overflow || b.saturated,
	}
	for _, p := range b.order {
		batch.Paths = append(batch.Paths, p)
		switch b.state[p] {
		case pathRemoved:
			batch.Removed = append(batch.Removed, p)
		case pathPresent:
			batch.Present = append(batch.Present, p)
		}
	}
	clear(b.state)
	b.order = nil
	b.overflow = false
	b.saturated = false
	b.pending = false
	return batch
}

// relieveLocked 上一条还压着没发完、合并器又攒满时的泄压。丢的只是「出现过」的路径——
// 它们只影响界面新鲜度，overflow 会让前端就地全量刷新；「消失」的路径是破坏防护的
// 计数依据，自己攒满一整批时才整批丢弃（同样靠 overflow 交前端重扫指纹兜底）。
func (b *eventBatcher) relieveLocked() {
	if len(b.state) < b.maxPaths {
		return
	}
	b.saturated = true
	kept := b.order[:0]
	for _, p := range b.order {
		if b.state[p] == pathRemoved {
			kept = append(kept, p)
		} else {
			delete(b.state, p)
		}
	}
	b.order = kept
	if len(kept) >= b.maxPaths {
		clear(b.state)
		b.order = nil
	}
}

// withoutWorktreeEvents 滤掉 AI 隔离 worktree（.cadt/worktree）内的通知。绝大多数批次
// 一条都不命中，原样返回不分配。
func withoutWorktreeEvents(events []watchEvent) []watchEvent {
	for i, e := range events {
		if !skipWorktreeEvent(e.Path) {
			continue
		}
		kept := make([]watchEvent, 0, len(events)-1)
		kept = append(kept, events[:i]...)
		for _, rest := range events[i+1:] {
			if !skipWorktreeEvent(rest.Path) {
				kept = append(kept, rest)
			}
		}
		return kept
	}
	return events
}
