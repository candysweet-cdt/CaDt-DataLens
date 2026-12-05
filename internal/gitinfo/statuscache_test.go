package gitinfo

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// waitInflight 等到 dir 的那次计算挂上在飞槽（或超时失败）。
func waitInflight(t *testing.T, c *statusCache, dir string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		repo := c.repos[statusKey(dir)]
		busy := repo != nil && repo.inflight != nil
		c.mu.Unlock()
		if busy {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("在飞调用没有挂上")
}

// 多窗口同时查同一仓库：只算一次，并入的调用拿到同一个结果。
// 同一目录的不同写法（大小写 / 分隔符 / 尾斜杠）必须落到同一个键上。
func TestStatusCacheCoalescesInflight(t *testing.T) {
	c := newStatusCache()
	release := make(chan struct{})
	var calls int32
	compute := func() *GitTreeStatus {
		atomic.AddInt32(&calls, 1)
		<-release
		return &GitTreeStatus{Available: true, Root: "r", Entries: []GitFileState{}}
	}
	spellings := []string{`D:\Repo`, "d:/repo/", `D:/repo`, `d:\REPO`}
	results := make([]*GitTreeStatus, len(spellings))
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); results[0] = c.get(spellings[0], compute) }()
	waitInflight(t, c, spellings[0])
	for i := 1; i < len(spellings); i++ {
		wg.Add(1)
		go func(i int) { defer wg.Done(); results[i] = c.get(spellings[i], compute) }(i)
	}
	time.Sleep(50 * time.Millisecond) // 让其余调用都排到在飞那次上
	close(release)
	wg.Wait()
	if calls != 1 {
		t.Fatalf("计算了 %d 次，期望 1 次（在飞合并）", calls)
	}
	for i, r := range results {
		if r != results[0] || !r.Available {
			t.Fatalf("%q 的调用没有并入同一次计算：%#v", spellings[i], r)
		}
	}
}

// 动作前就在飞的那次被摘掉：发起方仍拿到自己那次的结果，但它不回填、不算「上一份好结果」，
// 动作后的刷新必须重新计算（否则回滚 / 提交后面板会闪回旧状态）。
func TestStatusCacheInvalidateDetachesInflight(t *testing.T) {
	c := newStatusCache()
	release := make(chan struct{})
	var calls int32
	compute := func() *GitTreeStatus {
		n := atomic.AddInt32(&calls, 1)
		if n == 1 {
			<-release
		}
		return &GitTreeStatus{Available: true, Root: "r", Head: fmt.Sprint(n), Entries: []GitFileState{}}
	}
	done := make(chan *GitTreeStatus, 1)
	go func() { done <- c.get("repo", compute) }()
	waitInflight(t, c, "repo")
	c.invalidate("repo")
	close(release)
	if first := <-done; first.Head != "1" {
		t.Fatalf("发起方应拿到自己那次的结果：%#v", first)
	}
	if _, _, ok := c.repoOf("repo"); ok {
		t.Fatal("被摘掉的那次不该回填成上一份好结果")
	}
	second := c.get("repo", compute)
	if calls != 2 || second.Head != "2" {
		t.Fatalf("失效后的刷新应重新计算：calls=%d result=%#v", calls, second)
	}
	if _, head, ok := c.repoOf("repo"); !ok || head != "2" {
		t.Fatalf("新结果应成为上一份好结果：ok=%v head=%q", ok, head)
	}
}

// status 超时不能显示成「工作区干净」：失败时整份换入上一份好结果并打上 Stale
// （分支 / HEAD / 条目 / 指纹是配套的，不逐字段混搭——新分支名配旧 HEAD 会让色条算错）。
func TestStatusCacheStaleUsesLastGood(t *testing.T) {
	c := newStatusCache()
	good := &GitTreeStatus{Available: true, Root: "r", Branch: "b", Head: "h1", Rev: "rev1",
		Entries: []GitFileState{{Path: "a", State: "modified"}}}
	if got := c.get("repo", func() *GitTreeStatus { return good }); got != good {
		t.Fatalf("首次结果应原样返回：%#v", got)
	}
	// 这次探针看到分支已经切走（切完之后 status 才超时）
	stale := func() *GitTreeStatus {
		return &GitTreeStatus{Available: true, Root: "r", Branch: "b2", Head: "", Stale: true, Entries: []GitFileState{}}
	}
	got := c.get("repo", stale)
	if !got.Stale || len(got.Entries) != 1 || got.Entries[0].Path != "a" {
		t.Fatalf("失败时应换入上一份好结果并标记过期：%#v", got)
	}
	if got.Root != "r" || got.Branch != "b" || got.Head != "h1" || got.Rev != "rev1" {
		t.Fatalf("应整份沿用上一份好结果：%#v", got)
	}
	// 失败的结果不覆盖上一份好结果
	if again := c.get("repo", stale); !again.Stale || len(again.Entries) != 1 {
		t.Fatalf("上一份好结果不该被失败的结果顶掉：%#v", again)
	}
	// 同一个目录换了仓库：上一份描述的是别的仓库，不能顶上去
	otherRepo := func() *GitTreeStatus {
		return &GitTreeStatus{Available: true, Root: "elsewhere", Stale: true, Entries: []GitFileState{}}
	}
	if got := c.get("repo", otherRepo); !got.Stale || len(got.Entries) != 0 || got.Root != "elsewhere" {
		t.Fatalf("仓库根不同就不该补位：%#v", got)
	}
}

// 失效要跨键生效：变更动作传的目录与状态查询传的可以不是同一个（回滚传仓库根、状态查询传
// 工作区目录，工作区是仓库子目录时两者不同键）。动作前就在飞的那次，之后到达的调用——
// 无论哪个键——都不能再并入它。
func TestStatusCacheInvalidateIsGlobalAcrossKeys(t *testing.T) {
	c := newStatusCache()
	release := make(chan struct{})
	var calls int32
	compute := func() *GitTreeStatus {
		n := atomic.AddInt32(&calls, 1)
		if n == 1 {
			<-release
		}
		return &GitTreeStatus{Available: true, Root: `D:\repo`, Head: fmt.Sprint(n), Entries: []GitFileState{}}
	}
	done := make(chan *GitTreeStatus, 1)
	go func() { done <- c.get(`D:\repo\sub`, compute) }() // 工作区目录（子目录）
	waitInflight(t, c, `D:\repo\sub`)
	c.invalidate(`D:\repo`) // 回滚动作传的是仓库根
	after := make(chan *GitTreeStatus, 1)
	go func() { after <- c.get(`D:\repo\sub`, compute) }()
	// 第二次计算已经起跑（说明没有并入第一次）
	deadline := time.Now().Add(2 * time.Second)
	for atomic.LoadInt32(&calls) < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if calls != 2 {
		t.Fatalf("失效之后到达的调用并入了动作前就在飞的那次：calls=%d", calls)
	}
	close(release)
	if first := <-done; first.Head != "1" {
		t.Fatalf("发起方应拿到自己那次的结果：%#v", first)
	}
	if second := <-after; second.Head != "2" {
		t.Fatalf("动作后的调用应拿到重新计算的结果：%#v", second)
	}
	// 第一次的结果不落账；落账的是第二次
	if _, head, ok := c.repoOf(`D:\repo\sub`); !ok || head != "2" {
		t.Fatalf("上一份好结果应是动作之后的那次：ok=%v head=%q", ok, head)
	}
	// 残留的在飞槽必须清掉，否则这个条目永远淘汰不掉
	c.mu.Lock()
	lingering := c.repos[statusKey(`D:\repo\sub`)].inflight != nil
	c.mu.Unlock()
	if lingering {
		t.Fatal("计算结束后在飞槽仍挂着")
	}
	for i := 0; i < statusCacheMaxRepos; i++ {
		c.get(fmt.Sprintf("other%d", i), func() *GitTreeStatus { return &GitTreeStatus{} })
	}
	c.mu.Lock()
	_, evicted := c.repos[statusKey(`D:\repo\sub`)]
	c.mu.Unlock()
	if evicted {
		t.Fatal("经历过失效的条目应能被正常淘汰")
	}
}

// 没有上一份好结果时如实返回：可用 + 过期 + 空表（前端看到 stale 就不会把它当干净）。
func TestStatusCacheStaleWithoutLastGood(t *testing.T) {
	c := newStatusCache()
	got := c.get("repo", func() *GitTreeStatus { return &GitTreeStatus{Available: true, Stale: true, Entries: []GitFileState{}} })
	if !got.Stale || !got.Available || len(got.Entries) != 0 {
		t.Fatalf("没有上一份时应原样返回过期结果：%#v", got)
	}
}

// 忽略清单这次没取到：条目表里换回上一份的 ignored 项，其余是新鲜的，指纹按最终内容重算。
func TestStatusCacheIgnoredMissingUsesLastGood(t *testing.T) {
	c := newStatusCache()
	first := &GitTreeStatus{Available: true, Root: "r", Entries: []GitFileState{{Path: "a", State: "modified"}, {Path: "ig", State: "ignored"}}}
	c.get("repo", func() *GitTreeStatus { return first })
	fresh := &GitTreeStatus{Available: true, Root: "r", IgnoredMissing: true,
		Entries: []GitFileState{{Path: "a", State: "modified"}, {Path: "u", State: "untracked"}}}
	got := c.get("repo", func() *GitTreeStatus { return fresh })
	want := []GitFileState{{Path: "a", State: "modified"}, {Path: "u", State: "untracked"}, {Path: "ig", State: "ignored"}}
	if got.IgnoredMissing || fmt.Sprint(got.Entries) != fmt.Sprint(want) {
		t.Fatalf("忽略清单应换回上一份：got=%v want=%v", got.Entries, want)
	}
	if got.Rev != statusRev(&GitTreeStatus{Available: true, Root: "r", Entries: want}) {
		t.Fatalf("指纹应按最终内容重算：%q", got.Rev)
	}
	if len(first.Entries) != 2 || len(fresh.Entries) != 2 {
		t.Fatal("不该改写传入的结果对象")
	}
}

// 目录不再是仓库：上一份好结果作废，之后的失败不能再把它顶出来。
func TestStatusCacheNotAvailableDropsLastGood(t *testing.T) {
	c := newStatusCache()
	good := &GitTreeStatus{Available: true, Root: "r", Entries: []GitFileState{{Path: "a", State: "modified"}}}
	c.get("repo", func() *GitTreeStatus { return good })
	if got := c.get("repo", func() *GitTreeStatus {
		return &GitTreeStatus{Reason: "不在 git 仓库内", Entries: []GitFileState{}}
	}); got.Available {
		t.Fatalf("不可用应如实返回：%#v", got)
	}
	got := c.get("repo", func() *GitTreeStatus { return &GitTreeStatus{Available: true, Stale: true, Entries: []GitFileState{}} })
	if !got.Stale || len(got.Entries) != 0 {
		t.Fatalf("作废的上一份不该再顶出来：%#v", got)
	}
}

func TestStatusCacheEvictsOldest(t *testing.T) {
	c := newStatusCache()
	ok := func() *GitTreeStatus { return &GitTreeStatus{Available: true, Entries: []GitFileState{}} }
	for i := 0; i < statusCacheMaxRepos+5; i++ {
		c.get(fmt.Sprintf("r%d", i), ok)
	}
	c.mu.Lock()
	n := len(c.repos)
	c.mu.Unlock()
	if n != statusCacheMaxRepos {
		t.Fatalf("记住了 %d 个目录，上限 %d", n, statusCacheMaxRepos)
	}
	if _, _, known := c.repoOf("r0"); known {
		t.Fatal("最久没用的目录应被淘汰")
	}
	if _, _, known := c.repoOf(fmt.Sprintf("r%d", statusCacheMaxRepos+4)); !known {
		t.Fatal("最近用过的目录不应被淘汰")
	}
}
