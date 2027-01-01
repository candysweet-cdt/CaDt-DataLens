package sessionstore

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func historyPacket(n int, text string) string {
	raw, _ := json.Marshal(map[string]any{
		"key":    fmt.Sprintf("batch-%d", n),
		"info":   map[string]string{"id": "sub-1", "rootSessionId": "s", "parentSessionId": "sub-parent"},
		"events": []string{text},
	})
	return string(raw)
}

func TestAgentHistoryPages(t *testing.T) {
	svc := withServiceAppData(t)
	store, _ := svc.store()
	seedSession(t, store, "s")
	dir, _ := store.SessionDir("s")
	appendBatch := func(n int, text string) {
		t.Helper()
		if err := svc.AISessionAppendAgentHistory("s", "sub-1", historyPacket(n, text)); err != nil {
			t.Fatal(err)
		}
	}
	read := func(cursor int64, count int, first string) int64 {
		t.Helper()
		page, err := svc.AISessionReadAgentHistory("s", "sub-1", cursor)
		var data struct {
			Before  int64
			Batches [][]string
		}
		if err != nil || json.Unmarshal([]byte(page), &data) != nil || len(data.Batches) != count || data.Batches[0][0] != first {
			t.Fatalf("回放内容不符，游标 %d，批数 %d，错误 %v", cursor, len(data.Batches), err)
		}
		return data.Before
	}
	appendBatch(1, "首条\n记录")
	huge := strings.Repeat("多字节\n", 500000) + "尾"
	appendBatch(2, huge)
	for i := 3; i <= 67; i++ {
		appendBatch(i, fmt.Sprint(i))
	}
	appendBatch(67, "重复回执")
	f, err := os.OpenFile(filepath.Join(dir, "sub-1"+historyLogSuffix), os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.WriteString("[未提交"); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	read(0, 64, "4")
	appendBatch(68, "新消息")
	before := read(0, 64, "5")
	before = read(before, 2, "3")
	before = read(before, 1, huge)
	if read(before, 1, "首条\n记录") != 0 {
		t.Fatal("已到最早一条")
	}
	if _, err := svc.AISessionReadAgentHistory("s", "sub-1", before-1); err == nil {
		t.Fatal("接受了半条事件")
	}
	list, err := svc.AISessionListAgentHistory("s")
	if err != nil || len(list) != 1 || !strings.Contains(list[0], "sub-parent") || len(list[0]) > 200 {
		t.Fatal("未返回轻量索引", err)
	}
}

func TestAgentHistoryLifetime(t *testing.T) {
	svc := withServiceAppData(t)
	store, _ := svc.store()
	seedSession(t, store, "s")
	dir, _ := store.SessionDir("s")
	packet := historyPacket(1, "记录")
	for _, tc := range [][3]string{
		{"s", "../sub-1", packet}, {"s", "sub-2", packet}, {"s2", "sub-1", packet},
		{"s", "sub-1", "[]"}, {"s", "sub-1", strings.Replace(packet, "记录", "坏\n行", 1)},
	} {
		if err := svc.AISessionAppendAgentHistory(tc[0], tc[1], tc[2]); err == nil {
			t.Fatal("接受非法写入", tc)
		}
	}
	appendOne := func() {
		t.Helper()
		if err := svc.AISessionAppendAgentHistory("s", "sub-1", packet); err != nil {
			t.Fatal(err)
		}
	}
	appendOne()
	if _, err := svc.AISessionWriteMetaWithRuns("s", `{"id":"s"}`, `[{"id":"sub-1"}]`); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AISessionWriteMetaWithRuns("s", `{"id":"s"}`, "[]"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(runSlotPath(dir, 0)); !os.IsNotExist(err) {
		t.Fatal("旧快照没有释放")
	}
	if raw, err := svc.AISessionReadAgentHistory("s", "sub-1", 0); err != nil || !strings.Contains(raw, "记录") {
		t.Fatal("释放快照误删执行记录", err)
	}
	if err := svc.AISessionWriteMeta("s", `{"id":"s"}`); err != nil {
		t.Fatal(err)
	}
	if err := svc.AISessionClearAgentHistory("s"); err != nil {
		t.Fatal(err)
	}
	if raw, err := svc.AISessionReadAgentHistory("s", "sub-1", 0); err != nil || raw != "" {
		t.Fatal("清空会话仍有记录")
	}
	if _, err := os.Stat(filepath.Join(dir, aiSessionMetaName)); err != nil {
		t.Fatal(err)
	}
	appendOne()
	if err := svc.AISessionDelete("s"); err != nil {
		t.Fatal(err)
	}
	if err := svc.AISessionAppendAgentHistory("s", "sub-1", packet); err == nil {
		t.Fatal("迟到的回执复活了已删除会话")
	}
}
