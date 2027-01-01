// transport_test.go：用临时账本验证传输指标的上报、查询、升级与手动回填。
// 旧库中的子代理用量没有 JSONL 副本，迁移和刷新都必须保留。
package usagestats

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func transportTestRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	previous := dataRoot
	dataRoot = func() string { return root }
	t.Cleanup(func() { Close(); dataRoot = previous })
	return root
}

func TestUsageTransportRecordRequests(t *testing.T) {
	transportTestRoot(t)
	svc := New(Deps{})
	for i, tc := range []struct {
		fields, transport, reuse string
		sent                     int64
	}{
		{`"transport":"http","connectionReuse":"new","sentBytes":4294967297,`, "http", "new", 4294967297},
		{`"transport":"ws-full","connectionReuse":"reused","sentBytes":300,`, "ws-full", "reused", 300},
		{`"transport":"ws-delta","connectionReuse":"reused","sentBytes":42,`, "ws-delta", "reused", 42},
		{`"transport":"other","connectionReuse":"maybe","sentBytes":-7,`, "", "", 0},
		{"", "", "", 0},
	} {
		payload := fmt.Sprintf(`{"sessionId":"s","messageId":"m%d","model":"model%d","statusCode":200,%s"usage":{"promptTokens":9}}`, i, i, tc.fields)
		if msg := svc.AIUsageStatsRecord(payload); msg != "" {
			t.Fatal(msg)
		}
		page := svc.AIUsageStatsRequests(0, 1, fmt.Sprintf(`{"model":"model%d"}`, i))
		if page.Error != "" || page.Total != 1 || len(page.Items) != 1 {
			t.Fatalf("请求日志查询失败：%+v", page)
		}
		b, err := json.Marshal(page.Items[0])
		if err != nil {
			t.Fatal(err)
		}
		var row map[string]any
		if err := json.Unmarshal(b, &row); err != nil {
			t.Fatal(err)
		}
		if row["statusCode"] != float64(200) || row["transport"] != tc.transport || row["connectionReuse"] != tc.reuse || row["sentBytes"] != float64(tc.sent) {
			t.Fatalf("传输指标 JSON 不符：%s → %s", payload, b)
		}
	}
}

func TestUsageTransportMigrationAndRefresh(t *testing.T) {
	root := transportTestRoot(t)
	for _, log := range []struct{ dir, id, lines string }{
		{sessionsDirName, "s", `{"t":"msg","m":{"role":"assistant","ts":1700000000000,"model":"main","transport":"ws-delta","connectionReuse":"reused","sentBytes":123,"usage":{"promptTokens":5}}}
{"t":"msg","m":{"role":"assistant","ts":1700000001000,"model":"old","usage":{"promptTokens":7}}}`},
		{groupsDirName, "g", `{"kind":"msg","gid":"msg1","role":"assistant","ts":1700000002000,"model":"group","transport":"ws-full","connectionReuse":"new","sentBytes":567,"usage":{"promptTokens":9}}`},
	} {
		dir := filepath.Join(root, log.dir, log.id)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, sessionLogName), []byte(log.lines+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// 仅缺三项传输列，已有主会话游标与子代理历史，文件大小和修改时间未变。
	oldSchema := strings.Replace(schemaSQL, `
	transport TEXT NOT NULL DEFAULT '',
	connection_reuse TEXT NOT NULL DEFAULT '',
	sent_bytes INTEGER NOT NULL DEFAULT 0,`, "", 1)
	if oldSchema == schemaSQL {
		t.Fatal("未构造出旧版结构")
	}
	raw, err := sql.Open("sqlite", Path())
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if _, err := raw.Exec(oldSchema + `
INSERT INTO usage_events (id,session_id,ts,model,prompt_tokens,owner_kind,agent_id,usage_estimated) VALUES
	('s:1700000000000','s',1700000000000,'main',5,'','',0),
	('sub:req','sub',1700000003000,'worker',11,'subagent','sub',1);`); err != nil {
		t.Fatal(err)
	}
	for _, log := range collectSessionLogs() {
		if _, err := raw.Exec(`INSERT INTO usage_sync_state (session_id, byte_offset, file_size, file_mtime) VALUES (?, ?, ?, ?)`, log.ID, log.Size, log.Size, log.Mtime); err != nil {
			t.Fatal(err)
		}
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	page, err := LoadRequests(0, 10, RequestFilter{})
	if err != nil || len(page.Items) != 2 || page.Items[0].Transport != "" || page.Items[0].ConnectionReuse != "" || page.Items[0].SentBytes != 0 {
		t.Fatalf("升级后旧行应无传输指标，查询不应触发扫描：%+v err=%v", page, err)
	}
	if err := Record(`{"sessionId":"s","ts":1700000001000,"model":"old","transport":"http","connectionReuse":"new","sentBytes":99,"usage":{"promptTokens":7}}`); err != nil {
		t.Fatal(err)
	}
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	Close()
	states, err := loadSyncStates()
	if err != nil || len(states) != 2 {
		t.Fatalf("重开库不应再次清游标：%+v err=%v", states, err)
	}
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	events, err := loadEvents()
	if err != nil || len(events) != 4 {
		t.Fatalf("重复刷新后事实条数不符：%+v err=%v", events, err)
	}
	byID := make(map[string]Event)
	for _, ev := range events {
		byID[ev.ID] = ev
	}
	if e := byID["sub:req"]; e.OwnerKind != "subagent" || e.AgentID != "sub" || !e.UsageEstimated || e.PromptTokens != 11 {
		t.Fatalf("子代理历史未保留：%+v", e)
	}
	for _, want := range []Event{
		{ID: "s:1700000000000", Transport: "ws-delta", ConnectionReuse: "reused", SentBytes: 123},
		{ID: "s:1700000001000", Transport: "http", ConnectionReuse: "new", SentBytes: 99},
		{ID: "group:g:msg1", Transport: "ws-full", ConnectionReuse: "new", SentBytes: 567},
	} {
		got := byID[want.ID]
		if got.Transport != want.Transport || got.ConnectionReuse != want.ConnectionReuse || got.SentBytes != want.SentBytes {
			t.Fatalf("刷新未补全或抹掉了传输指标：got=%+v want=%+v", got, want)
		}
	}
	snap, err := LoadSnapshot("30d")
	if err != nil || snap.Summary.TotalRequests != 4 || snap.Summary.TotalTokens != 32 {
		t.Fatalf("刷新后汇总不符：%+v err=%v", snap.Summary, err)
	}
}
