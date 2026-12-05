package watch

// gitroot_test.go：git 仓库根监听的归属簿记（平台无关）与真实事件（Windows）。
//
// 簿记规则：一窗一槽、重复调用换根、空根即停；窗口的工作区槽正好盯着仓库根时不单开
// （同一棵树不开第二路），工作区根换走后再补开；窗口关闭 / 全量收口一并摘除。

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestWatchGitRootBookkeeping(t *testing.T) {
	w := NewWatcher(Deps{})
	rootA := t.TempDir()
	rootB := t.TempDir()
	defer w.UnwatchAll()

	slotOf := func(owner string) (registered, ownSlot bool) {
		w.mu.Lock()
		defer w.mu.Unlock()
		g := w.gitRoots[owner]
		return g != nil, g != nil && g.slot != nil
	}
	if registered, _ := slotOf("main"); registered {
		t.Fatal("还没登记就有记录")
	}
	// 没登记的窗口停掉是空操作；根为空 = 停掉
	UnwatchGitRoot(w, "main")
	if err := WatchGitRoot(w, "main", ""); err != nil {
		t.Fatal(err)
	}
	if registered, _ := slotOf("main"); registered {
		t.Fatal("空根 = 停掉，不该留下登记")
	}
	// 目录不存在：报错且不留下半条登记
	if err := WatchGitRoot(w, "main", filepath.Join(rootA, "missing")); err == nil {
		t.Fatal("不存在的目录应报错")
	}
	if registered, _ := slotOf("main"); registered {
		t.Fatal("报错后不该留下登记")
	}

	// 登记仓库根：窗口没有工作区槽，要为它单开一路
	if err := WatchGitRoot(w, "main", rootA); err != nil {
		t.Fatal(err)
	}
	if registered, own := slotOf("main"); !registered || !own {
		t.Fatalf("登记后应单开监听：registered=%v own=%v", registered, own)
	}
	if got := len(w.slots); got != 0 {
		t.Fatalf("仓库根监听不该占用工作区槽：%d", got)
	}
	// 工作区槽正好盯着仓库根：撤掉单开的那路（事件走 workspace-changed）
	if err := w.WatchWorkspaceFor("main", rootA); err != nil {
		t.Fatal(err)
	}
	if registered, own := slotOf("main"); !registered || own {
		t.Fatalf("被工作区槽覆盖时不应再单开：registered=%v own=%v", registered, own)
	}
	// 工作区根换走：补开
	if err := w.WatchWorkspaceFor("main", rootB); err != nil {
		t.Fatal(err)
	}
	if _, own := slotOf("main"); !own {
		t.Fatal("工作区根换走后应补开仓库根监听")
	}
	// 工作区根清空：同样补开（上一条已补开，这里验证不重复开）
	w.UnwatchWorkspaceFor("main")
	w.mu.Lock()
	dup := w.gitRoots["main"].slot
	w.mu.Unlock()
	if dup == nil {
		t.Fatal("工作区监听撤销后仓库根监听应仍在")
	}
	// 换根：只替换自己的
	if err := WatchGitRoot(w, "main", rootB); err != nil {
		t.Fatal(err)
	}
	w.mu.Lock()
	gotRoot := w.gitRoots["main"].root
	w.mu.Unlock()
	if gotRoot != rootB {
		t.Fatalf("换根失败：%q", gotRoot)
	}
	// 不同窗口互不影响；按窗口摘除只动自己的
	if err := WatchGitRoot(w, "main-2", rootA); err != nil {
		t.Fatal(err)
	}
	UnwatchGitRoot(w, "main")
	if registered, _ := slotOf("main"); registered {
		t.Fatal("main 的登记应已摘除")
	}
	if registered, _ := slotOf("main-2"); !registered {
		t.Fatal("main-2 的登记不应被摘除")
	}
	w.UnwatchAll()
	if registered, _ := slotOf("main-2"); registered {
		t.Fatal("全量收口后应无登记")
	}
}

// 真实目录通知（Windows）：仓库根监听发 git-changed；被工作区槽覆盖后不再单发，
// 工作区根换走后恢复。
//
// 断言一律按「某个文件有没有出现在某类事件里」写，不数事件个数：NTFS 上一次写入常来
// 两批通知（写入一次、句柄关闭后的元数据更新一次），按个数断言会抖。
func TestWatchGitRootEmitsGitChanged(t *testing.T) {
	if !Supported() {
		t.Skip("当前平台不支持目录监听")
	}
	root := t.TempDir()
	other := t.TempDir()
	var mu sync.Mutex
	type emitted struct {
		name     string
		root     string
		paths    []string
		overflow bool
	}
	var events []emitted
	w := NewWatcher(Deps{
		Emit: func(event string, data any) {
			payload, _ := data.(map[string]interface{})
			paths, _ := payload["paths"].([]string)
			overflow, _ := payload["overflow"].(bool)
			mu.Lock()
			events = append(events, emitted{name: event, root: payload["root"].(string), paths: paths, overflow: overflow})
			mu.Unlock()
		},
		Logf: func(string, string, ...any) {},
	})
	defer w.UnwatchAll()

	// saw：名为 name 的事件里有没有出现过文件 file（任一批次、任一路径）
	saw := func(name, file string) bool {
		mu.Lock()
		defer mu.Unlock()
		for _, e := range events {
			if e.name != name {
				continue
			}
			for _, p := range e.paths {
				if filepath.Base(p) == file {
					return true
				}
			}
		}
		return false
	}
	waitSaw := func(name, file string) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if saw(name, file) {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("等不到带 %s 的 %s 事件", file, name)
	}
	countNamed := func(name string) int {
		mu.Lock()
		defer mu.Unlock()
		n := 0
		for _, e := range events {
			if e.name == name {
				n++
			}
		}
		return n
	}
	touch := func(dir, name string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	if err := WatchGitRoot(w, "main", root); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond) // 等监听 goroutine 挂上目录
	touch(root, "a.txt")
	waitSaw("git-changed", "a.txt")
	if countNamed("workspace-changed") != 0 {
		t.Fatal("仓库根监听不该发 workspace-changed（破坏防护按它计数，不能被第二路灌重）")
	}
	mu.Lock()
	var first *emitted
	for i := range events {
		if events[i].name == "git-changed" {
			first = &events[i]
			break
		}
	}
	overflow, gotRoot := first.overflow, first.root
	mu.Unlock()
	if gotRoot != root || overflow {
		t.Fatalf("git-changed 载荷不对：root=%q overflow=%v", gotRoot, overflow)
	}

	// 工作区槽盯上同一个根：单开的那路撤掉，之后的变化只走 workspace-changed
	if err := w.WatchWorkspaceFor("main", root); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	touch(root, "b.txt")
	waitSaw("workspace-changed", "b.txt")
	time.Sleep(400 * time.Millisecond)
	if saw("git-changed", "b.txt") {
		t.Fatal("被工作区槽覆盖后不该再发 git-changed")
	}

	// 工作区根换走：仓库根监听补开
	if err := w.WatchWorkspaceFor("main", other); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	touch(root, "c.txt")
	waitSaw("git-changed", "c.txt")
}
