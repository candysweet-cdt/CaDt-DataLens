package usagestats

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"datalens/internal/appdata"
)

// ===== 事件与日志行解析 =====
func TestEventFromInput(t *testing.T) {
	now := time.Now().UnixMilli()
	ev, err := eventFromInput(RecordInput{
		SessionID: " s1 ", Ts: 1700000000,
		Model: " deepseek-chat ", ModelMs: 3200, TtftMs: 900, StatusCode: 200,
		Usage: &UsageField{PromptTokens: 100, CompletionTokens: 50},
	})
	if err != nil {
		t.Fatal(err)
	}
	if ev.SessionID != "s1" || ev.Model != "deepseek-chat" {
		t.Fatalf("字段没归一：%+v", ev)
	}
	if ev.ModelMs != 3200 || ev.TtftMs != 900 || ev.StatusCode != 200 {
		t.Fatalf("请求日志字段没保留：%+v", ev)
	}
	if ev.Ts != 1700000000000 {
		t.Fatalf("秒级时间戳没转毫秒：%d", ev.Ts)
	}
	if ev.TotalTokens != 150 {
		t.Fatalf("total 缺失时没回退输入+输出：%d", ev.TotalTokens)
	}
	if ev.ID != "s1:1700000000000" {
		t.Fatalf("幂等键不对：%s", ev.ID)
	}
	// 负值裁剪 + 显式 total 优先
	ev, err = eventFromInput(RecordInput{
		SessionID: "s1", Ts: now, Model: "", Usage: &UsageField{PromptTokens: -5, CompletionTokens: -1, TotalTokens: 30},
	})
	if err != nil {
		t.Fatal(err)
	}
	if ev.PromptTokens != 0 || ev.CompletionTokens != 0 || ev.TotalTokens != 30 {
		t.Fatalf("负值没裁剪或 total 没保留：%+v", ev)
	}
	if ev.Model != unknownModelName {
		t.Fatalf("空模型名没兜底：%q", ev.Model)
	}
	if ev.StatusCode != 0 || ev.ModelMs != 0 || ev.TtftMs != 0 {
		t.Fatalf("缺省请求字段应归零：%+v", ev)
	}
	// 异常状态码裁剪为「未记录」
	ev, err = eventFromInput(RecordInput{
		SessionID: "s1", Ts: now, StatusCode: 42,
		Usage: &UsageField{TotalTokens: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	if ev.StatusCode != 0 {
		t.Fatalf("非法状态码没裁剪：%d", ev.StatusCode)
	}
	// 群聊带 messageId 时幂等键优先用它（与扫描侧 gid 对齐）
	ev, err = eventFromInput(RecordInput{
		SessionID: "group:g1", MessageID: "gm-1", Ts: now,
		Usage: &UsageField{TotalTokens: 5},
	})
	if err != nil {
		t.Fatal(err)
	}
	if ev.ID != "group:g1:gm-1" {
		t.Fatalf("messageId 幂等键：%s", ev.ID)
	}
	// 超长 messageId 裁剪，避免一条异常载荷把主键撑爆
	ev, err = eventFromInput(RecordInput{
		SessionID: "s1", MessageID: strings.Repeat("x", 300), Ts: now,
		Usage: &UsageField{TotalTokens: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(ev.ID) > len("s1:")+256 {
		t.Fatalf("messageId 没截断：%d", len(ev.ID))
	}
	// 非法载荷
	if _, err := eventFromInput(RecordInput{SessionID: "", Usage: &UsageField{}}); err == nil {
		t.Fatal("空 sessionId 应报错")
	}
	// 上游未回 usage（nil）不做本地估算、也不写 0 token 占位，直接报错跳过
	if _, err := eventFromInput(RecordInput{SessionID: "s1", Ts: now, Model: "gpt-6.3-astra", StatusCode: 200, Usage: nil}); err == nil {
		t.Fatal("空 usage 应报错，不写入事实库")
	}
}

func TestParseSessionLogLine(t *testing.T) {
	line := []byte(`{"v":1,"t":"msg","mid":"m1","m":{"role":"assistant","ts":1700000000000,"model":"claude-sonnet","modelAccount":"acct","modelMs":2500,"firstTokenMs":800,"statusCode":200,"usage":{"promptTokens":120,"completionTokens":80,"totalTokens":200,"cachedTokens":10,"cacheWriteTokens":5,"reasoningTokens":30}}}` + "\n")
	ev, ok := parseSessionLogLine("sess", line)
	if !ok {
		t.Fatal("正常的 assistant 用量行应解析成功")
	}
	if ev.ID != "sess:1700000000000" || ev.Model != "claude-sonnet" || ev.ModelAccount != "acct" {
		t.Fatalf("字段不对：%+v", ev)
	}
	if ev.TotalTokens != 200 || ev.CachedTokens != 10 || ev.CacheWriteTokens != 5 || ev.ReasoningTokens != 30 {
		t.Fatalf("token 不对：%+v", ev)
	}
	if ev.ModelMs != 2500 || ev.TtftMs != 800 || ev.StatusCode != 200 {
		t.Fatalf("请求日志字段不对：%+v", ev)
	}
	// 思考文本可见时推理耗时在生成窗口内：隐藏推理量清零（速度不扣）。
	visible := []byte(`{"v":1,"t":"msg","m":{"role":"assistant","ts":1700000002000,"reasoning":"想了一会儿","usage":{"promptTokens":10,"completionTokens":40,"reasoningTokens":25}}}` + "\n")
	ev, ok = parseSessionLogLine("sess", visible)
	if !ok || ev.ReasoningTokens != 0 {
		t.Fatalf("可见思考应清零隐藏推理：ok=%v %+v", ok, ev)
	}
	// 用户消息 / 无 ts / 无 usage（含 status=done 但上游没回 usage）/ 本地估算行 都跳过
	for _, raw := range []string{
		`{"v":1,"t":"msg","mid":"m2","m":{"role":"user","ts":1700000000000}}`,
		`{"v":1,"t":"msg","mid":"m4","m":{"role":"assistant","usage":{"totalTokens":1}}}`,
		`{"v":1,"t":"msg","mid":"m5","m":{"role":"assistant","ts":1700000000000,"status":"error","error":"401"}}`,
		`{"v":1,"t":"msg","mid":"m6","m":{"role":"assistant","ts":1700000000000,"usage":null,"error":"网关错误"}}`,
		`{"v":1,"t":"msg","mid":"m7","m":{"role":"assistant","ts":1700000003000,"model":"gpt-6.3-astra","status":"done","statusCode":200,"usage":null,"modelMs":6000}}`,
		`{"v":1,"t":"msg","mid":"m8","m":{"role":"assistant","ts":1700000000000,"usage":null,"model":""}}`,
		`{"v":1,"t":"msg","mid":"m9","m":{"role":"assistant","ts":1700000000000,"usage":null,"model":"m","status":"stopped"}}`,
		`{"v":1,"t":"msg","mid":"m10","m":{"role":"assistant","ts":1700000000000,"model":"m","status":"done","usageEstimated":true,"usage":{"totalTokens":50500}}}`,
		`{"v":1,"t":"msg","mid":"m11","m":{"role":"assistant","ts":1700000000000,"model":"m","status":"done","usage":{"promptTokens":0,"completionTokens":0,"totalTokens":0}}}`,
		`{"v":1,"t":"header","id":"sess"}`,
		`not json`,
	} {
		if _, ok := parseSessionLogLine("sess", []byte(raw)); ok {
			t.Fatalf("不该解析：%s", raw)
		}
	}
	// total 缺失回退
	ev, ok = parseSessionLogLine("sess", []byte(`{"v":1,"t":"msg","m":{"role":"assistant","ts":1700000001000,"usage":{"promptTokens":3,"completionTokens":4}}}`))
	if !ok || ev.TotalTokens != 7 {
		t.Fatalf("total 回退失败：%+v ok=%v", ev, ok)
	}
}

func TestParseGroupLogLine(t *testing.T) {
	line := []byte(`{"kind":"msg","gid":"gm-1","role":"assistant","ts":1700000000000,"model":"gpt-x","modelAccount":"账号A","agentName":"成员A","statusCode":200,"usage":{"promptTokens":30,"completionTokens":20,"totalTokens":50},"timing":{"totalMs":1234,"ttftMs":456}}` + "\n")
	ev, ok := parseGroupLogLine("group:g1", line)
	if !ok {
		t.Fatal("正常群聊发言应解析成功")
	}
	if ev.ID != "group:g1:gm-1" || ev.SessionID != "group:g1" {
		t.Fatalf("群聊幂等键/会话：%+v", ev)
	}
	if ev.Model != "gpt-x" || ev.ModelAccount != "账号A" || ev.TotalTokens != 50 || ev.TurnMs != 1234 {
		t.Fatalf("群聊字段：%+v", ev)
	}
	if ev.ModelMs != 1234 || ev.TtftMs != 456 || ev.StatusCode != 200 {
		t.Fatalf("群聊请求日志字段：%+v", ev)
	}
	for _, raw := range []string{
		`{"kind":"system","role":"assistant","ts":1700000000000,"usage":{"totalTokens":1}}`,
		`{"kind":"msg","role":"user","ts":1700000000000,"usage":{"totalTokens":1}}`,
		`{"kind":"msg","role":"assistant","usage":{"totalTokens":1}}`,
		`not json`,
	} {
		if _, ok := parseGroupLogLine("group:g1", []byte(raw)); ok {
			t.Fatalf("不该解析：%s", raw)
		}
	}
	if _, ok := parseGroupLogLine("group:g1", []byte(`{"kind":"msg","role":"assistant","model":"gpt-x","ts":1700000000000,"usage":null}`)); ok {
		t.Fatal("群聊无 usage 行不应计入")
	}
	if _, ok := parseGroupLogLine("group:g1", []byte(`{"kind":"msg","role":"assistant","model":"gpt-x","ts":1700000000000,"usageEstimated":true,"usage":{"totalTokens":999}}`)); ok {
		t.Fatal("群聊本地估算行不应计入")
	}
	// 没有 gid 时回退到 ts
	ev, ok = parseGroupLogLine("group:g1", []byte(`{"kind":"msg","role":"assistant","ts":1700000001000,"usage":{"totalTokens":2}}`))
	if !ok || ev.ID != "group:g1:1700000001000" {
		t.Fatalf("gid 缺失回退：%+v ok=%v", ev, ok)
	}
}

// ===== 请求加载与迁移 =====
func TestStewardAttributionSurvivesReplay(t *testing.T) {
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() { Close(); dataRoot = appdata.Root })
	for _, payload := range []string{
		`{"sessionId":"sub-1","messageId":"r1","ownerKind":"subagent","rootTaskId":"root","agentId":"sub-1","parentAgentId":"root","depth":1,"callKind":"subagent","requestState":"failed","usage":{}}`,
		`{"sessionId":"steward","messageId":"r2","ownerKind":"steward","rootTaskId":"root","callKind":"dispatch","requestState":"finished","usage":{"promptTokens":4,"completionTokens":2}}`,
	} {
		for i := 0; i < 2; i++ {
			if err := Record(payload); err != nil {
				t.Fatal(err)
			}
		}
	}
	events, err := loadEvents()
	if err != nil || len(events) != 2 {
		t.Fatalf("events %v %v", events, err)
	}
	rows, total, err := loadRequestRows(0, 10, RequestFilter{})
	if err != nil || total != 2 || len(rows) != 2 {
		t.Fatalf("rows %v %v", rows, err)
	}
	for _, e := range events {
		if e.RootTaskID != "root" || (e.OwnerKind == "subagent" && (e.Depth != 1 || e.AgentID != "sub-1" || e.ParentAgentID != "root" || e.RequestState != "failed")) ||
			(e.OwnerKind == "steward" && (e.CallKind != "dispatch" || e.TotalTokens != 6)) {
			t.Fatalf("attribution %+v", e)
		}
		matched := false
		for _, r := range rows {
			if r.Attribution == e.Attribution {
				matched = true
			}
		}
		if !matched {
			t.Fatal("request attribution missing")
		}
	}
}

func TestLoadRequests(t *testing.T) {
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() {
		Close()
		dataRoot = appdata.Root
	})
	base := time.Now().UnixMilli()
	for i := 0; i < 3; i++ {
		payload := fmt.Sprintf(`{"sessionId":"s%d","ts":%d,"model":"m%d","modelAccount":"acct-%d","modelMs":%d,"ttftMs":%d,"statusCode":200,"usage":{"promptTokens":%d,"completionTokens":%d,"cachedTokens":5,"cacheWriteTokens":2,"reasoningTokens":%d}}`,
			i, base+int64(i), i, i, 1000+i, 100+i, 100+i, 50+i, 7+i)
		if err := Record(payload); err != nil {
			t.Fatal(err)
		}
	}
	page, err := LoadRequests(0, 2, RequestFilter{})
	if err != nil {
		t.Fatal(err)
	}
	if page.Total != 3 || len(page.Items) != 2 {
		t.Fatalf("第一页：%+v", page)
	}
	if page.Items[0].Ts != base+2 || page.Items[0].ModelAccount != "acct-2" || page.Items[0].ModelMs != 1002 || page.Items[0].TtftMs != 102 || page.Items[0].StatusCode != 200 || page.Items[0].ReasoningTokens != 9 {
		t.Fatalf("倒序/字段：%+v", page.Items[0])
	}
	if page.Items[1].Ts != base+1 {
		t.Fatalf("第二行应为中间一条：%+v", page.Items[1])
	}
	page, err = LoadRequests(2, 2, RequestFilter{})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || page.Items[0].Ts != base {
		t.Fatalf("最后一页：%+v", page)
	}
	// 非法分页参数收敛：负 offset → 0，0 limit → 默认 10
	page, err = LoadRequests(-5, 0, RequestFilter{})
	if err != nil {
		t.Fatal(err)
	}
	if page.Offset != 0 || page.Limit != 10 || len(page.Items) != 3 {
		t.Fatalf("分页参数收敛：%+v", page)
	}
}

func TestLoadRequestsFilter(t *testing.T) {
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() {
		Close()
		dataRoot = appdata.Root
	})
	now := time.Now()
	todayMs := now.UnixMilli()
	loc := now.Location()
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	dayMs := int64(86400 * 1000)
	// 今日凌晨 0:30 可能晚于 now（跨日边界测试不稳定）：用 now 与 now-30m，二者都在今天则 today 计数为 2，
	// 若跨午夜（now-30m 落在昨天）下面用动态期望对齐。
	recs := []string{
		fmt.Sprintf(`{"sessionId":"s1","ts":%d,"model":"gpt-6.3-astra","modelAccount":"ChatGPT","statusCode":200,"modelMs":5000,"usage":{"promptTokens":80,"completionTokens":20}}`, todayMs-60*1000),
		fmt.Sprintf(`{"sessionId":"s1","ts":%d,"model":"deepseek-v4.1-flash","modelAccount":"OpenCode Go","statusCode":200,"usage":{"promptTokens":100,"completionTokens":20}}`, todayMs-120*1000),
		fmt.Sprintf(`{"sessionId":"s2","ts":%d,"model":"gpt-6.3-astra","modelAccount":"ChatGPT","usage":{"totalTokens":200}}`, todayMs-10*dayMs),
		fmt.Sprintf(`{"sessionId":"s3","ts":%d,"model":"sensenova-6.9-flash","modelAccount":"SenseNova","usage":{"totalTokens":50}}`, todayMs-2*dayMs),
	}
	for _, payload := range recs {
		if err := Record(payload); err != nil {
			t.Fatal(err)
		}
	}
	todayCount := int64(1)
	if midnight.UnixMilli() <= todayMs-120*1000 {
		todayCount = 2
	}
	sevenDayCount := int64(3)
	if midnight.Add(-6*24*time.Hour).UnixMilli() > todayMs-2*dayMs {
		sevenDayCount--
	}

	if p, err := LoadRequests(0, 10, RequestFilter{Model: "gpt-6.3-astra"}); err != nil || p.Total != 2 || len(p.Items) != 2 {
		t.Fatalf("按模型精确筛选：err=%v page=%+v", err, p)
	}
	if p, _ := LoadRequests(0, 10, RequestFilter{Query: "chatgpt"}); p.Total != 2 {
		t.Fatalf("关键字大小写不敏感匹配账号：%+v", p)
	}
	if p, _ := LoadRequests(0, 10, RequestFilter{Query: "sensenova%"}); p.Total != 0 {
		t.Fatalf("通配符 %% 不应按 LIKE 通配符解释：%+v", p)
	}
	if p, _ := LoadRequests(0, 10, RequestFilter{Range: "today"}); p.Total != todayCount {
		t.Fatalf("今日范围：want %d got %+v", todayCount, p)
	}
	if p, _ := LoadRequests(0, 10, RequestFilter{Range: "today", Model: "gpt-6.3-astra"}); p.Total > 1 {
		t.Fatalf("今日 + 模型组合筛选：%+v", p)
	}
	if p, _ := LoadRequests(0, 10, RequestFilter{Range: "7d"}); p.Total != sevenDayCount {
		t.Fatalf("近 7 日范围：want %d got %+v", sevenDayCount, p)
	}
	if p, _ := LoadRequests(0, 1, RequestFilter{Model: "gpt-6.3-astra"}); p.Total != 2 || len(p.Items) != 1 {
		t.Fatalf("筛选后的分页 Total 应为命中总数：%+v", p)
	}
	svc := &Service{}
	if bad := svc.AIUsageStatsRequests(0, 10, "{bad"); bad.Error == "" {
		t.Fatal("非法筛选 JSON 应返回错误文本")
	}
}

func TestBuildSnapshot24hRollingAndAllModels(t *testing.T) {
	loc := time.Local
	now := time.Date(2026, 12, 26, 4, 30, 0, 0, loc)
	at := func(day, hour int) int64 {
		return time.Date(2026, 12, day, hour, 0, 0, 0, loc).UnixMilli()
	}
	events := []Event{
		{ID: "old", SessionID: "s1", Ts: at(25, 3), Model: "old-only-model", TotalTokens: 500}, // 窗口外（24h 窗口从昨日 5 点起）
		{ID: "y1", SessionID: "s1", Ts: at(25, 20), Model: "ds-model", TotalTokens: 700},       // 跨午夜：昨天 20 点在窗口内
		{ID: "t1", SessionID: "s2", Ts: at(26, 0), Model: "astra-model", TotalTokens: 0},       // 0 点 0 token 行仍计入小时桶
		{ID: "t2", SessionID: "s2", Ts: at(26, 4), Model: "ds-model", PromptTokens: 800, CompletionTokens: 200, TotalTokens: 1000},
	}
	snap := buildSnapshot(events, "24h", now)
	// 24h 窗口 = 含当前整点小时在内的 24 个整点小时：12-25 05:00 ~ 12-26 04:00（跨午夜滚动）。
	if snap.Range != "24h" || len(snap.HourlyUsage) != 24 {
		t.Fatalf("24h 快照窗口：%s / %d 桶", snap.Range, len(snap.HourlyUsage))
	}
	if first, last := snap.HourlyUsage[0], snap.HourlyUsage[23]; first.Date != "2026-12-25" || first.Hour != 5 || last.Date != "2026-12-26" || last.Hour != 4 {
		t.Fatalf("24h 小时桶首尾：first=%+v last=%+v", first, last)
	}
	// 昨日 20:00 的 700 tokens 落在桶 15（5 + 15 = 20）；桶带日期，跨午夜不与今天 0 点混桶。
	if h := snap.HourlyUsage[15]; h.Date != "2026-12-25" || h.Hour != 20 || len(h.Models) != 1 || h.Models[0].Model != "ds-model" || h.Models[0].Tokens != 700 {
		t.Fatalf("跨午夜小时桶不符：%+v", h)
	}
	if h := snap.HourlyUsage[19]; h.Date != "2026-12-26" || h.Hour != 0 || len(h.Models) != 1 || h.Models[0].Model != "astra-model" || h.Models[0].Tokens != 0 {
		t.Fatalf("0 点小时桶不符：%+v", h)
	}
	if h := snap.HourlyUsage[23]; len(h.Models) != 1 || h.Models[0].Model != "ds-model" || h.Models[0].Tokens != 1000 {
		t.Fatalf("当前小时桶不符：%+v", h)
	}
	for i := 0; i < 24; i++ {
		if i == 15 || i == 19 || i == 23 {
			continue
		}
		if len(snap.HourlyUsage[i].Models) != 0 {
			t.Fatalf("无数据小时应补空桶：%+v", snap.HourlyUsage[i])
		}
	}
	// 窗口聚合只含窗口内的模型（昨日 3 点的 old-only-model 在窗口外）；逐日行覆盖窗口跨到的两天、只计窗口内的量。
	if len(snap.Models) != 2 || snap.Models[0].Model != "ds-model" || snap.Models[0].Tokens != 1700 {
		t.Fatalf("24h 窗口模型聚合不符：%+v", snap.Models)
	}
	if len(snap.DailyModelUsage) != 2 || snap.DailyModelUsage[0].Date != "2026-12-25" || snap.DailyModelUsage[1].Date != "2026-12-26" {
		t.Fatalf("24h 逐日窗口：%+v", snap.DailyModelUsage)
	}
	if row := snap.DailyModelUsage[0]; len(row.Models) != 1 || row.Models[0].Tokens != 700 {
		t.Fatalf("昨日逐日行只应含窗口内的 700：%+v", row)
	}
	// 汇总卡恒为全历史（含窗口外 500）；Today* 仍是今天 0 点至今。
	if snap.Summary.TodayTokens != 1000 || snap.Summary.TodayRequests != 2 || snap.Summary.TotalTokens != 2200 || snap.Summary.TotalRequests != 4 {
		t.Fatalf("24h 汇总口径不符：%+v", snap.Summary)
	}
	if len(snap.AllModels) != 3 {
		t.Fatalf("AllModels 应含全历史模型（含窗口外独有）：%+v", snap.AllModels)
	}
}

// 老库升级：补 model_ms/ttft_ms/status_code，并清空一次扫描游标让历史会话重读回填。
func TestEnsureDBMigratesRequestLogColumns(t *testing.T) {
	Close()
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() {
		Close()
		dataRoot = appdata.Root
	})

	raw, err := sql.Open("sqlite", filepath.Join(root, usageDBFileName))
	if err != nil {
		t.Fatal(err)
	}
	_, err = raw.Exec(`
CREATE TABLE usage_events (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL,
	ts INTEGER NOT NULL,
	model TEXT NOT NULL DEFAULT '',
	model_account TEXT NOT NULL DEFAULT '',
	prompt_tokens INTEGER NOT NULL DEFAULT 0,
	completion_tokens INTEGER NOT NULL DEFAULT 0,
	total_tokens INTEGER NOT NULL DEFAULT 0,
	cached_tokens INTEGER NOT NULL DEFAULT 0,
	cache_write_tokens INTEGER NOT NULL DEFAULT 0,
	turn_ms INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE usage_sync_state (
	session_id TEXT PRIMARY KEY,
	byte_offset INTEGER NOT NULL DEFAULT 0,
	file_size INTEGER NOT NULL DEFAULT 0,
	file_mtime INTEGER NOT NULL DEFAULT 0,
	prefix_hash TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO usage_sync_state (session_id, byte_offset, file_size, file_mtime, prefix_hash, updated_at)
VALUES ('s1', 10, 20, 30, 'abc', 1);
`)
	if err != nil {
		_ = raw.Close()
		t.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	if err := ensureDB(); err != nil {
		t.Fatal(err)
	}
	conn := db()
	if conn == nil {
		t.Fatal("迁移后连接为空")
	}
	rows, err := conn.Query(`PRAGMA table_info(usage_events)`)
	if err != nil {
		t.Fatal(err)
	}
	columns := make(map[string]bool, 16)
	for rows.Next() {
		var cid, notNull, pk int
		var name, typ string
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			_ = rows.Close()
			t.Fatal(err)
		}
		columns[name] = true
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"model_ms", "ttft_ms", "status_code", "reasoning_tokens"} {
		if !columns[name] {
			t.Fatalf("迁移后缺列 %s：%+v", name, columns)
		}
	}
	var count int
	if err := conn.QueryRow(`SELECT COUNT(*) FROM usage_sync_state`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("迁移后应清空扫描游标，实际剩 %d 条", count)
	}
}

// ===== 快照与热力图 =====
func TestBuildSnapshotStreaks(t *testing.T) {
	loc := time.Local
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, loc)
	at := func(day, hour int) int64 {
		return time.Date(2026, 11, day, hour, 0, 0, 0, loc).UnixMilli()
	}
	events := []Event{
		{ID: "a", SessionID: "s1", Ts: at(17, 10), Model: "m1", TotalTokens: 100, TurnMs: 2 * time.Hour.Milliseconds()},
		{ID: "b", SessionID: "s1", Ts: at(17, 12), Model: "m1", TotalTokens: 50},
		{ID: "c", SessionID: "s2", Ts: at(18, 9), Model: "m2", TotalTokens: 200},
		{ID: "d", SessionID: "s2", Ts: at(19, 9), Model: "m1", TotalTokens: 300},
		{ID: "e", SessionID: "s3", Ts: at(15, 9), Model: "m2", TotalTokens: 10},
	}
	snap := buildSnapshot(events, "7d", now)
	if snap.Summary.TotalTokens != 660 {
		t.Fatalf("总量：%d", snap.Summary.TotalTokens)
	}
	if snap.Summary.CurrentStreakDays != 3 || snap.Summary.LongestStreakDays != 3 {
		t.Fatalf("连续天数：current=%d longest=%d", snap.Summary.CurrentStreakDays, snap.Summary.LongestStreakDays)
	}
	if snap.Summary.ActiveDays != 4 {
		t.Fatalf("活跃天数：%d", snap.Summary.ActiveDays)
	}
	if snap.Summary.PeakDayTokens != 300 || snap.Summary.PeakDay != "2026-11-19" {
		t.Fatalf("峰值日：%+v", snap.Summary)
	}
	if snap.Summary.LongestSessionMs != 2*time.Hour.Milliseconds() {
		t.Fatalf("最长聊天时长应取 turnMs：%d", snap.Summary.LongestSessionMs)
	}
	if snap.Summary.TotalSessions != 3 || snap.Summary.TotalRequests != 5 {
		t.Fatalf("会话/请求数：%+v", snap.Summary)
	}

	// 未来时间戳（时钟回拨）归到当前时刻：汇总与热力图口径保持一致
	future := append(events, Event{ID: "f", SessionID: "s4", Ts: now.AddDate(0, 0, 3).UnixMilli(), Model: "m1", TotalTokens: 70})
	snap = buildSnapshot(future, "7d", now)
	if snap.Summary.ActiveDays != 4 || snap.Summary.TotalTokens != 730 || snap.Summary.LastDay != "2026-11-19" {
		t.Fatalf("未来时间戳口径：%+v", snap.Summary)
	}

	// 今天没有用量：当前连续归 0，最长连续不变
	tomorrow := now.AddDate(0, 0, 1)
	snap = buildSnapshot(events, "7d", tomorrow)
	if snap.Summary.CurrentStreakDays != 0 || snap.Summary.LongestStreakDays != 3 {
		t.Fatalf("次日口径：current=%d longest=%d", snap.Summary.CurrentStreakDays, snap.Summary.LongestStreakDays)
	}
}

func TestBuildSnapshotRange(t *testing.T) {
	loc := time.Local
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, loc)
	old := time.Date(2026, 10, 1, 10, 0, 0, 0, loc).UnixMilli() // 窗口外
	recent := time.Date(2026, 11, 18, 10, 0, 0, 0, loc).UnixMilli()
	events := []Event{
		{ID: "old", SessionID: "s1", Ts: old, Model: "old-model", TotalTokens: 900},
		{ID: "new", SessionID: "s2", Ts: recent, Model: "new-model", TotalTokens: 100},
	}
	snap := buildSnapshot(events, "7d", now)
	if snap.Range != "7d" {
		t.Fatalf("range 归一：%s", snap.Range)
	}
	if len(snap.DailyModelUsage) != 7 {
		t.Fatalf("7d 应有 7 个日桶：%d", len(snap.DailyModelUsage))
	}
	if len(snap.Models) != 1 || snap.Models[0].Model != "new-model" {
		t.Fatalf("环形图只应含窗口内模型：%+v", snap.Models)
	}
	if snap.Models[0].Share != 1 {
		t.Fatalf("窗口内占比：%f", snap.Models[0].Share)
	}
	if snap.Summary.TotalTokens != 1000 {
		t.Fatalf("汇总应含全历史：%d", snap.Summary.TotalTokens)
	}
	// 30d 同样只含窗口内模型（10-01 仍在 30 天外）
	snap = buildSnapshot(events, "30d", now)
	if len(snap.DailyModelUsage) != 30 {
		t.Fatalf("30d 应有 30 个日桶：%d", len(snap.DailyModelUsage))
	}
	if len(snap.Models) != 1 {
		t.Fatalf("30d 模型数：%+v", snap.Models)
	}
	// 未知 range 按 30d 兜底
	snap = buildSnapshot(events, "bogus", now)
	if snap.Range != "30d" || len(snap.DailyModelUsage) != 30 {
		t.Fatalf("未知 range 兜底：%s/%d", snap.Range, len(snap.DailyModelUsage))
	}
}

// 账号 / 供应商维度：按唯一 id 归并（同名账号不合并），分组不参与；历史行没有 id 时退回名字。
func TestBuildSnapshotDimensions(t *testing.T) {
	loc := time.Local
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, loc)
	ts := time.Date(2026, 11, 18, 10, 0, 0, 0, loc).UnixMilli()
	events := []Event{
		// 两个账号都叫「同名」，但 id 不同：必须分成两条
		{ID: "a1", SessionID: "s", Ts: ts, Model: "m", ModelAccount: "同名", AccountID: "profile-a", Provider: "openai", TotalTokens: 100},
		{ID: "a2", SessionID: "s", Ts: ts, Model: "m", ModelAccount: "同名", AccountID: "profile-b", Provider: "openai", TotalTokens: 300},
		// 历史行：只有名字，没有 id
		{ID: "a3", SessionID: "s", Ts: ts, Model: "m", ModelAccount: "老账号", TotalTokens: 600},
	}
	snap := buildSnapshot(events, "30d", now)
	if len(snap.Accounts) != 3 {
		t.Fatalf("同名不同 id 必须分开、历史行单独一条：%+v", snap.Accounts)
	}
	if snap.Accounts[0].Key != "name:老账号" || snap.Accounts[0].Tokens != 600 {
		t.Fatalf("按 token 降序、历史行按名字归类：%+v", snap.Accounts[0])
	}
	keys := map[string]bool{}
	for _, row := range snap.Accounts {
		keys[row.Key] = true
	}
	if !keys["id:profile-a"] || !keys["id:profile-b"] {
		t.Fatalf("账号维度必须用 id 作键：%+v", snap.Accounts)
	}
}

func TestEventFromInputIdentity(t *testing.T) {
	ev, err := eventFromInput(RecordInput{
		SessionID: "s1", Ts: 1, Model: "m", ModelAccount: "账号", AccountID: "profile-a", Provider: "anthropic",
		Usage: &UsageField{TotalTokens: 10},
	})
	if err != nil {
		t.Fatalf("eventFromInput: %v", err)
	}
	if ev.AccountID != "profile-a" || ev.Provider != "anthropic" {
		t.Fatalf("账号 id / 供应商必须透传：%+v", ev)
	}
}

func TestBuildHeatmapCap(t *testing.T) {
	loc := time.Local
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, loc)
	old := time.Date(2024, 1, 1, 10, 0, 0, 0, loc)
	events := []Event{{ID: "x", SessionID: "s", Ts: old.UnixMilli(), Model: "m", TotalTokens: 5}}
	snap := buildSnapshot(events, "7d", now)
	if len(snap.Heatmap.Days) > heatmapMaxDays {
		t.Fatalf("热力图没有按 371 天截断：%d", len(snap.Heatmap.Days))
	}
	if snap.Heatmap.EndDate != "2026-11-19" {
		t.Fatalf("heatmap 结束日：%s", snap.Heatmap.EndDate)
	}
	if snap.Summary.FirstDay != "2024-01-01" {
		t.Fatalf("汇总仍应记录真实首日：%s", snap.Summary.FirstDay)
	}
	// 空数据
	empty := buildSnapshot(nil, "7d", now)
	if empty.Summary.TotalTokens != 0 || len(empty.Heatmap.Days) != 0 || len(empty.DailyModelUsage) != 7 {
		t.Fatalf("空数据快照：%+v", empty)
	}
}

// ===== 日志增量同步 =====
func TestSyncSessionLogIncremental(t *testing.T) {
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() {
		Close()
		dataRoot = appdata.Root
	})

	dir := filepath.Join(root, "ai-sessions", "abcd1234", "sess-1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "session.v1.jsonl")
	line := func(ts int64, tokens int64) string {
		return `{"v":1,"t":"msg","mid":"m-` + time.UnixMilli(ts).Format("150405") + `","m":{"role":"assistant","ts":` + strconv.FormatInt(ts, 10) + `,"model":"m1","usage":{"promptTokens":` + strconv.FormatInt(tokens, 10) + `,"completionTokens":0,"totalTokens":` + strconv.FormatInt(tokens, 10) + `}}}` + "\n"
	}
	if err := os.WriteFile(logPath, []byte(`{"v":1,"t":"header","id":"sess-1"}`+"\n"+line(1700000000000, 10)), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	events, err := loadEvents()
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 || events[0].TotalTokens != 10 {
		t.Fatalf("首次导入：%+v", events)
	}

	// 追加一条 + 一个未写完的尾行：只导入完整行
	appendText := line(1700000001000, 20) + `{"v":1,"t":"msg","m":{"role":"assistant","ts":1700000002000,"usage":{"totalTokens":3`
	if err := appendFile(logPath, appendText); err != nil {
		t.Fatal(err)
	}
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	events, _ = loadEvents()
	if len(events) != 2 {
		t.Fatalf("增量导入应只收完整行：%d %+v", len(events), events)
	}

	// 文件没变：再扫一次不新增
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	events, _ = loadEvents()
	if len(events) != 2 {
		t.Fatalf("无变化重复扫描不应新增：%d", len(events))
	}

	// 补完尾行：下一轮接上
	if err := appendFile(logPath, "}}}\n"); err != nil {
		t.Fatal(err)
	}
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	events, _ = loadEvents()
	if len(events) != 3 {
		t.Fatalf("补完尾行应导入第 3 条：%d", len(events))
	}

	// 文件被截断重写：从头重读，幂等键去重后总数不翻倍
	if err := os.WriteFile(logPath, []byte(line(1700000000000, 10)), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	events, _ = loadEvents()
	if len(events) != 3 {
		t.Fatalf("截断重写后总数应稳定：%d", len(events))
	}

	// 截断后又增长到超过旧 offset：只靠 size/mtime 会从新文件中间续读、漏掉前段；
	// 前缀指纹不匹配时必须从头读。
	rewritten := line(1700000000000, 10) + line(1700000004000, 40) + line(1700000005000, 50) + line(1700000006000, 60)
	if len(rewritten) <= len(line(1700000000000, 10)+line(1700000001000, 20)+line(1700000002000, 3)) {
		t.Fatal("测试前提：重写后的文件必须长于旧游标")
	}
	if err := os.WriteFile(logPath, []byte(rewritten), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	events, _ = loadEvents()
	if len(events) != 6 {
		t.Fatalf("截断后增长应从头上报，不能漏前段：%d %+v", len(events), events)
	}
}

func TestSyncGroupLog(t *testing.T) {
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() {
		Close()
		dataRoot = appdata.Root
	})
	dir := filepath.Join(root, "ai-groups", "g1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	line1 := `{"kind":"msg","gid":"gm-1","role":"assistant","ts":1700000000000,"model":"m1","usage":{"totalTokens":10}}` + "\n"
	line2 := `{"kind":"msg","gid":"gm-2","role":"assistant","ts":1700000001000,"model":"m1","usage":{"totalTokens":20}}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, "session.v1.jsonl"), []byte(line1+line2), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := SyncAll(); err != nil {
		t.Fatal(err)
	}
	events, err := loadEvents()
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 {
		t.Fatalf("群聊导入条数：%d", len(events))
	}
	if events[0].SessionID != "group:g1" || events[0].TotalTokens != 10 {
		t.Fatalf("群聊事件：%+v", events[0])
	}
}

func appendFile(path, text string) error {
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(text)
	return err
}

// 日汇总表与触发器：LoadSnapshot（读 usage_daily）必须与逐事件纯聚合 buildSnapshot 口径完全一致，
// 且 upsert 覆盖旧值时汇总同步增减、不重复累加。
func TestLoadSnapshotDailyMatchesEventAggregation(t *testing.T) {
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() {
		Close()
		dataRoot = appdata.Root
	})
	now := time.Now()
	ts := func(hoursAgo int) int64 { return now.Add(-time.Duration(hoursAgo) * time.Hour).UnixMilli() }
	payloads := []string{
		fmt.Sprintf(`{"sessionId":"s1","ts":%d,"model":"m1","modelAccount":"甲","accountId":"a1","provider":"openai","turnMs":5000,"usage":{"promptTokens":100,"completionTokens":20,"totalTokens":120}}`, ts(1)),
		// 预测下一句（辅助用途）
		fmt.Sprintf(`{"sessionId":"s1","messageId":"aux-p1","callKind":"predict","ts":%d,"model":"aux-m","modelAccount":"乙","accountId":"a2","turnMs":0,"usage":{"promptTokens":500,"completionTokens":10,"totalTokens":510}}`, ts(1)+1),
		// 标题生成
		fmt.Sprintf(`{"sessionId":"s1","messageId":"aux-t1","callKind":"title","ts":%d,"model":"aux-m","modelAccount":"乙","accountId":"a2","usage":{"promptTokens":200,"completionTokens":8,"totalTokens":208}}`, ts(1)+2),
		// 自动分类器
		fmt.Sprintf(`{"sessionId":"s2","messageId":"aux-c1","callKind":"classifier","ts":%d,"model":"m1","modelAccount":"甲","accountId":"a1","usage":{"promptTokens":300,"completionTokens":5,"totalTokens":305}}`, ts(2)),
		// 上下文压缩（40 小时前，落在 30d 内、今日外）
		fmt.Sprintf(`{"sessionId":"s2","messageId":"aux-cp1","callKind":"compact","ts":%d,"model":"aux-m","modelAccount":"乙","accountId":"a2","usage":{"promptTokens":2000,"completionTokens":300,"totalTokens":2300}}`, ts(40)),
		// 同名不同 id 账号 + 昨天窗口外模型
		fmt.Sprintf(`{"sessionId":"s3","ts":%d,"model":"old-m","modelAccount":"甲","accountId":"a3","usage":{"promptTokens":900,"completionTokens":100,"totalTokens":1000}}`, ts(24*40)),
	}
	for _, p := range payloads {
		if err := Record(p); err != nil {
			t.Fatal(err)
		}
	}
	assertMatch := func(stage string) {
		t.Helper()
		events, err := loadEvents()
		if err != nil {
			t.Fatal(err)
		}
		for _, rk := range []string{"24h", "7d", "30d"} {
			got, err := LoadSnapshot(rk)
			if err != nil {
				t.Fatalf("%s LoadSnapshot(%s): %v", stage, rk, err)
			}
			want := buildSnapshot(events, rk, time.Now())
			got.GeneratedAt = 0
			want.GeneratedAt = 0
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("%s range=%s 快照与日汇总不一致：\n got=%+v\nwant=%+v", stage, rk, got.Summary, want.Summary)
			}
		}
	}
	assertMatch("首次写入后")
	// 幂等覆盖：同一会话+时间戳重放但 token 变大（模拟 upsert 更新旧行），触发器应扣旧加新
	if err := Record(fmt.Sprintf(`{"sessionId":"s1","ts":%d,"model":"m1","modelAccount":"甲","accountId":"a1","provider":"openai","turnMs":5000,"usage":{"promptTokens":400,"completionTokens":50,"totalTokens":450}}`, ts(1))); err != nil {
		t.Fatal(err)
	}
	assertMatch("upsert 覆盖后")

	snap, err := LoadSnapshot("30d")
	if err != nil {
		t.Fatal(err)
	}
	purposeTokens := map[string]int64{}
	for _, row := range snap.Purposes {
		purposeTokens[row.Label] = row.Tokens
	}
	if purposeTokens["预测下一句"] != 510 || purposeTokens["标题生成"] != 208 || purposeTokens["自动分类器"] != 305 ||
		purposeTokens["上下文压缩"] != 2300 || purposeTokens["对话与其他"] != 450 {
		t.Fatalf("按用途聚合不对：%+v", snap.Purposes)
	}
	// 请求日志按用途筛选
	if p, err := LoadRequests(0, 10, RequestFilter{Kind: kindPredict}); err != nil || p.Total != 1 {
		t.Fatalf("按 predict 筛选日志：%+v %v", p, err)
	}
	if p, err := LoadRequests(0, 20, RequestFilter{Kind: "other"}); err != nil || p.Total != 2 {
		t.Fatalf("按 other 筛选日志：%+v %v", p, err)
	}
}

// 补估算标记列绝不清游标；估算行可入库带标记，0 占位不覆盖估算、实测可覆盖估算。
func TestEnsureEstimatedColumnKeepsCursorsAndPriority(t *testing.T) {
	Close()
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() {
		Close()
		dataRoot = appdata.Root
	})
	raw, err := sql.Open("sqlite", filepath.Join(root, usageDBFileName))
	if err != nil {
		t.Fatal(err)
	}
	// 建一个缺 usage_estimated 列的老库（且其他列齐全，模拟上轮迁移前的状态）
	schemaWithoutEst := strings.Replace(schemaSQL, ",\n\tusage_estimated INTEGER NOT NULL DEFAULT 0\n", "\n", 1)
	if strings.Contains(schemaWithoutEst, "usage_estimated") {
		t.Fatal("测试前提：老库表定义不应含 usage_estimated")
	}
	if _, err := raw.Exec(schemaWithoutEst + `
INSERT INTO usage_sync_state (session_id, byte_offset, file_size, file_mtime, prefix_hash, updated_at) VALUES ('s1', 123, 456, 789, 'abcd', 1);
`); err != nil {
		_ = raw.Close()
		t.Fatal(err)
	}
	_ = raw.Close()

	if err := ensureDB(); err != nil {
		t.Fatal(err)
	}
	var colCount int
	if err := db().QueryRow(`SELECT COUNT(*) FROM pragma_table_info('usage_events') WHERE name = 'usage_estimated'`).Scan(&colCount); err != nil || colCount != 1 {
		t.Fatalf("老库应补出 usage_estimated 列：colCount=%d err=%v", colCount, err)
	}
	var cursorCount int
	if err := db().QueryRow(`SELECT COUNT(*) FROM usage_sync_state`).Scan(&cursorCount); err != nil || cursorCount != 1 {
		t.Fatalf("补估算标记列绝不能清同步游标：count=%d err=%v", cursorCount, err)
	}

	base := time.Now().UnixMilli()
	estPayload := fmt.Sprintf(`{"sessionId":"s1","ts":%d,"model":"m1","usageEstimated":true,"usage":{"promptTokens":50000,"completionTokens":800,"totalTokens":50800}}`, base)
	if err := Record(estPayload); err != nil {
		t.Fatal(err)
	}
	// 同幂等键 0 token 非估算行不能覆盖估算
	if err := Record(fmt.Sprintf(`{"sessionId":"s1","ts":%d,"model":"m1","usage":{"totalTokens":0}}`, base)); err != nil {
		t.Fatal(err)
	}
	page, err := LoadRequests(0, 10, RequestFilter{})
	if err != nil || page.Total != 1 || !page.Items[0].UsageEstimated || page.Items[0].PromptTokens != 50000 {
		t.Fatalf("0 占位覆盖了估算行或标记丢失：err=%v page=%+v", err, page)
	}
	// 后续真实 usage > 0 允许覆盖估算并去掉估算标记
	if err := Record(fmt.Sprintf(`{"sessionId":"s1","ts":%d,"model":"m1","usage":{"promptTokens":60000,"completionTokens":900,"totalTokens":60900}}`, base)); err != nil {
		t.Fatal(err)
	}
	page, err = LoadRequests(0, 10, RequestFilter{})
	if err != nil || page.Total != 1 || page.Items[0].UsageEstimated || page.Items[0].PromptTokens != 60000 {
		t.Fatalf("实测行未覆盖估算：err=%v page=%+v", err, page)
	}
}

func TestSuggestionDailyCounts(t *testing.T) {
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() { Close(); dataRoot = appdata.Root })
	now := time.Now()
	for _, event := range []struct {
		kind string
		days int
	}{{"requested", 0}, {"shown", 0}, {"edited", 0}, {"requested", -1}} {
		if err := Record(fmt.Sprintf(`{"ts":%d,"suggestionEvent":"%s","modelMs":123,"savedChars":4}`, now.AddDate(0, 0, event.days).UnixMilli(), event.kind)); err != nil {
			t.Fatal(err)
		}
	}
	// 昨天同一时刻已落在最近 24 个整点小时之外。
	for k, want := range map[string]int64{"24h": 1, "7d": 2, "30d": 2} {
		s, err := LoadSnapshot(k)
		if err != nil || s.Suggestions["requested"] != want || s.Suggestions["elapsed"] != 123 || s.Suggestions["chars"] != 4 || s.Summary.TotalRequests != 0 {
			t.Fatalf("%v %+v", err, s)
		}
	}
}

func TestSuggestionHourBoundary(t *testing.T) {
	root := t.TempDir()
	dataRoot = func() string { return root }
	t.Cleanup(func() { Close(); dataRoot = appdata.Root })
	now := time.Date(2026, 12, 30, 20, 21, 0, 0, time.Local)
	start := time.Date(2026, 12, 29, 21, 0, 0, 0, time.Local)
	// 旧版只有日期的记录保留在日统计，不能推测其所在小时。
	if err := withDB(func(db *sql.DB) error {
		_, err := db.Exec(`INSERT INTO suggestion_daily VALUES(?, 'requested', 7, 0, 0)`, start.Format(dayLayout))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for _, at := range []time.Time{start.Add(-time.Millisecond), start, start.Add(time.Minute), now} {
		for _, kind := range []string{"requested", "shown", "direct"} {
			if err := recordSuggestion(RecordInput{Ts: at.UnixMilli(), SuggestionEvent: kind, ModelMs: 123, SavedChars: 4}); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, tc := range []struct {
		key             string
		at              time.Time
		requests, shown int64
	}{
		{"24h", now, 3, 3}, {"24h", now.Add(time.Hour), 1, 1},
		{"7d", now, 11, 4}, {"30d", now, 11, 4},
	} {
		s, err := loadSnapshotDailyAt(tc.key, tc.at)
		m := s.Suggestions
		if err != nil || m["requested"] != tc.requests || m["shown"] != tc.shown || m["elapsed"] != 123*tc.shown || m["chars"] != 4*tc.shown {
			t.Fatalf("%+v: %v %v", tc, err, m)
		}
	}
}

func TestAdvisorPurposeIsSeparate(t *testing.T) {
	key, label := callKindPurpose(kindAdvisor)
	if key != "purpose:advisor" || label != "顾问咨询" {
		t.Fatalf("advisor purpose = %q %q", key, label)
	}
	if other, _ := callKindPurpose(""); other != "purpose:other" {
		t.Fatalf("empty kind folded into %q", other)
	}
}
