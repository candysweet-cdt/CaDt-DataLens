package crashrecovery

// recovery_test.go：崩溃自愈两阶段流程的护栏（2026-12 随流程从根壳迁入）。
//
// 事故背景：对话中进程闪退后，下次启动的崩溃自愈用 CacheIDs() 全量清理，
// 把上次会话的运行日志（panic 堆栈就写在那里）一起删掉，导致无现场可查。这里锁住：
// app-logs 必须被排除；其余条目一个不少且保序；归档先于清理；工作区段按根去重。

import (
	"reflect"
	"strings"
	"testing"

	"datalens/internal/storage"
)

func TestCleanIDsSkipsAppLogs(t *testing.T) {
	in := []string{"run-temp", storage.LocAppLogs, "session-index", "webview-cache"}
	want := []string{"run-temp", "session-index", "webview-cache"}

	got := cleanIDs(in)
	if len(got) != len(want) {
		t.Fatalf("cleanIDs = %v，期望 %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("cleanIDs = %v，期望 %v（须保持原顺序）", got, want)
		}
	}
	if in[1] != storage.LocAppLogs {
		t.Fatal("cleanIDs 不应改写调用方切片")
	}
	// 不含 app-logs 的输入原样返回。
	if got := cleanIDs([]string{"ai-logs"}); len(got) != 1 || got[0] != "ai-logs" {
		t.Fatalf("cleanIDs([ai-logs]) = %v", got)
	}
	if got := cleanIDs(nil); len(got) != 0 {
		t.Fatalf("cleanIDs(nil) = %v", got)
	}
}

// 回归：app-logs 必须真在缓存全集里，且本包记录的 ID 与 storage 条目表等值。
// 条目哪天改名或移出 inCache，cleanSkip 就悄悄失效了。
func TestCleanSetStillContainsAppLogs(t *testing.T) {
	if appLogsID != storage.LocAppLogs {
		t.Fatalf("appLogsID(%q) 与 storage.LocAppLogs(%q) 不等值：条目表改名请同步本包", appLogsID, storage.LocAppLogs)
	}
	// 只建一张条目表：CacheIDs 是纯表逻辑，不碰磁盘（storage 随 App 装配，不是包级单例）。
	s := storage.New(storage.Deps{Location: func(string) string { return "" }})
	ids := s.CacheIDs()
	cleaned := cleanIDs(ids)
	for _, id := range cleaned {
		if id == storage.LocAppLogs {
			t.Fatal("cleanIDs 仍包含 app-logs：崩溃现场会被删掉")
		}
	}
	if len(cleaned) != len(ids)-1 {
		t.Fatalf("应只剔除 app-logs 一条：%d → %d（条目表变了就同步这里）", len(ids), len(cleaned))
	}
}

// recHarness 组装带记录的假依赖，返回实例与记录（调用序 / 清理入参 / 日志行）。
type recHarness struct {
	r            *Recovery
	calls        []string   // archive:<src> / clear / workspace:<root> 按时间序
	clearedIDs   [][]string // 每次 Clear 收到的条目
	clearedRoots []string   // 每次 Clear 收到的根（"" = app 段）
	logs         []string   // level:format 前若干字符
}

func newRecHarness(t *testing.T) *recHarness {
	t.Helper()
	h := &recHarness{}
	h.r = New(Deps{
		Logf:              func(level, format string, _ ...any) { h.logs = append(h.logs, level+":"+format) },
		ArchiveCrashLog:   func(src string) { h.calls = append(h.calls, "archive:"+src) },
		CacheIDs:          func() []string { return []string{"run-temp", appLogsID, "session-index", "webview-cache"} },
		WorkspaceCacheIDs: func() []string { return []string{"ws-worklog", "ws-tmp"} },
		Clear: func(ids []string, root string) CleanReport {
			h.calls = append(h.calls, "clear")
			h.clearedIDs = append(h.clearedIDs, ids)
			h.clearedRoots = append(h.clearedRoots, root)
			return CleanReport{Freed: 1024, Succeeded: len(ids) - 1, Scheduled: 1}
		},
	})
	h.r.take = func() (*Marker, bool) { return nil, false }
	t.Cleanup(func() {})
	return h
}

func (h *recHarness) crash() {
	h.r.take = func() (*Marker, bool) {
		return &Marker{PID: 4242, Mode: "main", StartedAt: "2026-12-07T05:00:00+08:00", Log: "app-20261206-2359.log"}, true
	}
}

// app 段：先归档崩溃日志再清缓存；清理范围排除 app-logs 且根为空；取到标记后置位待清。
func TestRunAppSegmentArchivesBeforeClear(t *testing.T) {
	h := newRecHarness(t)
	h.crash()
	h.r.RunAppSegment()

	if len(h.calls) < 2 || !strings.HasPrefix(h.calls[0], "archive:") || h.calls[1] != "clear" {
		t.Fatalf("必须先归档再清理，实际调用序 %v", h.calls)
	}
	if got := h.calls[0]; got != "archive:app-20261206-2359.log" {
		t.Fatalf("归档的应是标记里的日志路径，实得 %q", got)
	}
	if len(h.clearedIDs) != 1 || len(h.clearedRoots) != 1 || h.clearedRoots[0] != "" {
		t.Fatalf("app 段应清一次且根为空：%v / %v", h.clearedRoots, h.clearedIDs)
	}
	want := []string{"run-temp", "session-index", "webview-cache"}
	if !reflect.DeepEqual(h.clearedIDs[0], want) {
		t.Fatalf("清理范围 = %v，期望 %v（app-logs 必须排除）", h.clearedIDs[0], want)
	}
	// 取到标记：待清置位，工作区段从此参与。
	h.r.RunWorkspaceSegment("D:/ws/a")
	if len(h.clearedRoots) != 2 || h.clearedRoots[1] != "D:/ws/a" {
		t.Fatalf("app 段后工作区段应参与清理：%v", h.clearedRoots)
	}
}

// app 段：没有遗留标记时整段 no-op，不归档不清、待清不置位。
func TestRunAppSegmentNoCrashNoop(t *testing.T) {
	h := newRecHarness(t)
	h.r.RunAppSegment()
	if len(h.calls) != 0 || len(h.logs) != 0 {
		t.Fatalf("无崩溃不应有任何动作：%v", h.calls)
	}
	h.r.RunWorkspaceSegment("D:/ws/a")
	if len(h.clearedRoots) != 0 {
		t.Fatal("未发生崩溃时工作区段应不参与")
	}
}

// 工作区段：按根去重（同根重复登记只清一次），不同根各清各的；空根 no-op。
func TestRunWorkspaceSegmentDedupByRoot(t *testing.T) {
	h := newRecHarness(t)
	h.crash()
	h.r.RunAppSegment()

	h.r.RunWorkspaceSegment("D:/ws/a")
	h.r.RunWorkspaceSegment(`D:\ws\a`) // 同根不同写法：Clean 后去重
	h.r.RunWorkspaceSegment("D:/ws/b")
	h.r.RunWorkspaceSegment("")

	if len(h.clearedRoots) != 3 {
		t.Fatalf("app 段 1 次 + 同根去重 + 空根 no-op 后应共清 3 次，实得 %v", h.clearedRoots)
	}
	for i, root := range []string{"", "D:/ws/a", "D:/ws/b"} {
		if h.clearedRoots[i] != root {
			t.Fatalf("第 %d 次清理根 = %q，期望 %q", i+1, h.clearedRoots[i], root)
		}
	}
	// 工作区段用的是工作区条目子集（ws-worklog / ws-tmp），不是 app 段全集。
	if got := h.clearedIDs[2]; !reflect.DeepEqual(got, []string{"ws-worklog", "ws-tmp"}) {
		t.Fatalf("工作区段清理范围 = %v，期望 ws 段条目", got)
	}
}
