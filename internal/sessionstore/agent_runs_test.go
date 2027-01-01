package sessionstore

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSessionLegacyOversizedAgentRuns(t *testing.T) {
	for _, tc := range []struct {
		name string
		runs string
	}{
		{"保留旧快照", ""},
		{"提交新快照", `[{"id":"new"}]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var indexed string
			svc := newTestService(t, Hooks{MetaChanged: func(id, data string) { indexed = data }}, nil)
			store, _ := svc.store()
			seedSession(t, store, "s1")
			dir, _ := store.SessionDir("s1")
			file := filepath.Join(dir, aiSessionMetaName)
			runs := `[{"id":"old","run":{"messages":[{"content":"` + strings.Repeat("字", 360000) + `"}]}}]`
			legacy := `{"id":"s1","scope":"full","workspace":"D:/proj","summary":{"text":"摘要"},"agentRuns":` + runs + `}`
			if err := os.WriteFile(file, []byte(legacy), 0600); err != nil {
				t.Fatal(err)
			}
			list, err := svc.AISessionList()
			if err != nil || len(list) != 1 || len(list[0]) > aiSessionMetaLimit ||
				!strings.Contains(list[0], `"scope":"full"`) || !strings.Contains(list[0], `"text":"摘要"`) ||
				!strings.Contains(list[0], `"agentRunsSlot":`) || strings.Contains(list[0], `"agentRuns":`) {
				t.Fatalf("列表未保留轻量元数据: %v", err)
			}
			if got, err := svc.AISessionReadAgentRuns("s1"); err != nil || got != runs {
				t.Fatalf("旧快照不可读: %v", err)
			}
			if got, err := os.ReadFile(file); err != nil || string(got) != legacy {
				t.Fatal("只读操作改写了旧档")
			}
			if _, err := svc.AISessionWriteMetaWithRuns("s1", `{"id":"s1","title":"改名","agentRunsSlot":0}`, tc.runs); err != nil {
				t.Fatal(err)
			}
			if got, err := os.ReadFile(file); err != nil || len(got) > aiSessionMetaLimit || !json.Valid(got) ||
				!strings.Contains(string(got), "改名") || string(got) != indexed {
				t.Fatal("迁移后磁盘与索引没有使用同一份轻量元数据")
			}
			want := runs
			if tc.runs != "" {
				want = tc.runs
			}
			if got, err := svc.AISessionReadAgentRuns("s1"); err != nil || got != want {
				t.Fatalf("迁移后快照不一致: %v", err)
			}
		})
	}
}

func TestSessionAgentRunsAtomicCommit(t *testing.T) {
	svc := withServiceAppData(t)
	store, _ := svc.store()
	seedSession(t, store, "s")
	dir, _ := store.SessionDir("s")
	const meta = `{"id":"s","agentRunsSlot":0}`
	for i, runs := range []string{`[{"id":"a"}]`, `[{"id":"b"}]`, ""} {
		if slot, err := svc.AISessionWriteMetaWithRuns("s", meta, runs); err != nil || slot != min(i, 1) {
			t.Fatalf("第 %d 次保存槽号不符：slot=%d err=%v", i+1, slot, err)
		}
	}
	// 旧占位仍传槽 0，实际指向的新槽 1 不能被改名回滚。让非活动槽不可写。
	if err := os.Remove(runSlotPath(dir, 0)); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if err := os.Mkdir(runSlotPath(dir, 0), 0700); err != nil {
		t.Fatal(err)
	}
	tooBig := `{"id":"s","title":"` + strings.Repeat("字", 350000) + `"}`
	save := func(data, runs string) error {
		_, err := svc.AISessionWriteMetaWithRuns("s", data, runs)
		return err
	}
	for _, tc := range []struct {
		name string
		save func() error
	}{
		{"普通保存超限", func() error { return svc.AISessionWriteMeta("s", tooBig) }},
		{"独立保存后仍超限", func() error { return save(tooBig, "") }},
		{"无效快照", func() error { return save(meta, "{}") }},
		{"独立快照写失败", func() error { return save(meta, `[{"id":"c"}]`) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.save(); err == nil {
				t.Fatal("应拒绝写入")
			}
			if got, err := svc.AISessionReadAgentRuns("s"); err != nil || got != `[{"id":"b"}]` {
				t.Fatalf("原快照被覆盖: %q, %v", got, err)
			}
		})
	}
	if _, err := svc.AISessionReadAgentRuns("../s"); err == nil {
		t.Fatal("必须校验会话 id")
	}
}
