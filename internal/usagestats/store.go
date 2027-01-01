// store.go：ai-usage.db 的生命周期、建表、事实写入与读取、扫描游标读写。
package usagestats

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const schemaSQL = `
CREATE TABLE IF NOT EXISTS suggestion_reviews (request_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_suggestion_reviews_ts ON suggestion_reviews(ts);
CREATE TABLE IF NOT EXISTS suggestion_daily (day_key TEXT, kind TEXT, n INTEGER, elapsed INTEGER, chars INTEGER, PRIMARY KEY(day_key,kind));
CREATE TABLE IF NOT EXISTS suggestion_hourly (hour_ms INTEGER, kind TEXT, n INTEGER, elapsed INTEGER, chars INTEGER, PRIMARY KEY(hour_ms,kind));
CREATE TABLE IF NOT EXISTS usage_events (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL,
	ts INTEGER NOT NULL,
	model TEXT NOT NULL DEFAULT '',
	model_account TEXT NOT NULL DEFAULT '',
	account_id TEXT NOT NULL DEFAULT '',
	provider TEXT NOT NULL DEFAULT '',
	prompt_tokens INTEGER NOT NULL DEFAULT 0,
	completion_tokens INTEGER NOT NULL DEFAULT 0,
	total_tokens INTEGER NOT NULL DEFAULT 0,
	cached_tokens INTEGER NOT NULL DEFAULT 0,
	cache_write_tokens INTEGER NOT NULL DEFAULT 0,
	reasoning_tokens INTEGER NOT NULL DEFAULT 0,
	turn_ms INTEGER NOT NULL DEFAULT 0,
	model_ms INTEGER NOT NULL DEFAULT 0,
	ttft_ms INTEGER NOT NULL DEFAULT 0,
	status_code INTEGER NOT NULL DEFAULT 0,
	transport TEXT NOT NULL DEFAULT '',
	connection_reuse TEXT NOT NULL DEFAULT '',
	sent_bytes INTEGER NOT NULL DEFAULT 0,
	owner_kind TEXT NOT NULL DEFAULT '',
	root_task_id TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	parent_agent_id TEXT NOT NULL DEFAULT '',
	depth INTEGER NOT NULL DEFAULT 0,
	call_kind TEXT NOT NULL DEFAULT '',
	request_state TEXT NOT NULL DEFAULT '',
	usage_estimated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts);
CREATE INDEX IF NOT EXISTS idx_usage_events_session ON usage_events(session_id);

CREATE TABLE IF NOT EXISTS usage_sync_state (
	session_id TEXT PRIMARY KEY,
	byte_offset INTEGER NOT NULL DEFAULT 0,
	file_size INTEGER NOT NULL DEFAULT 0,
	file_mtime INTEGER NOT NULL DEFAULT 0,
	prefix_hash TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL DEFAULT 0
);
`

const upsertEventSQL = `
INSERT INTO usage_events (
	id, session_id, ts, model, model_account, account_id, provider,
	prompt_tokens, completion_tokens, total_tokens, cached_tokens, cache_write_tokens, reasoning_tokens,
	turn_ms, model_ms, ttft_ms, status_code, transport, connection_reuse, sent_bytes,
	owner_kind, root_task_id, agent_id, parent_agent_id, depth, call_kind, request_state, usage_estimated
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
	ts = excluded.ts,
	model = excluded.model,
	model_account = excluded.model_account,
	account_id = excluded.account_id,
	provider = excluded.provider,
	prompt_tokens = excluded.prompt_tokens,
	completion_tokens = excluded.completion_tokens,
	total_tokens = excluded.total_tokens,
	cached_tokens = excluded.cached_tokens,
	cache_write_tokens = excluded.cache_write_tokens,
	reasoning_tokens = excluded.reasoning_tokens,
	turn_ms = excluded.turn_ms,
	model_ms = excluded.model_ms,
	ttft_ms = excluded.ttft_ms,
	status_code = excluded.status_code,
	-- 刷新时旧消息可能没有传输指标，未知值不能抹掉已上报的实测值。
	transport = COALESCE(NULLIF(excluded.transport, ''), usage_events.transport),
	connection_reuse = COALESCE(NULLIF(excluded.connection_reuse, ''), usage_events.connection_reuse),
	sent_bytes = COALESCE(NULLIF(excluded.sent_bytes, 0), usage_events.sent_bytes),
	owner_kind = excluded.owner_kind,
	root_task_id = excluded.root_task_id,
	agent_id = excluded.agent_id,
	parent_agent_id = excluded.parent_agent_id,
	depth = excluded.depth,
	call_kind = excluded.call_kind,
	request_state = excluded.request_state,
	usage_estimated = excluded.usage_estimated
WHERE NOT (usage_events.usage_estimated = 1 AND excluded.usage_estimated = 0
	AND excluded.total_tokens = 0 AND excluded.prompt_tokens = 0 AND excluded.completion_tokens = 0)
`

func ensureDB() error {
	mu.Lock()
	defer mu.Unlock()
	return ensureDBLocked()
}

func ensureDBLocked() error {
	if dbHandle != nil {
		return nil
	}
	path := Path()
	if path == "" {
		return errors.New("应用数据目录不可用")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	conn, err := sql.Open("sqlite", path)
	if err != nil {
		return err
	}
	conn.SetMaxOpenConns(1)
	// 单连接串行化本进程读写；多窗口跨进程由 busy_timeout + WAL 处理（同 sessionindex.go）。
	_, _ = conn.Exec("PRAGMA busy_timeout=5000")
	_, _ = conn.Exec("PRAGMA journal_mode=WAL")
	_, _ = conn.Exec("PRAGMA synchronous=NORMAL")
	if _, err := conn.Exec(schemaSQL); err != nil {
		_ = conn.Close()
		return err
	}
	if err := migrateUsageColumns(conn); err != nil {
		_ = conn.Close()
		return err
	}
	// 日汇总表 usage_daily 与触发器就位（首次创建在单事务内回填一次）。
	if err := ensureUsageDailyLocked(conn); err != nil {
		_ = conn.Close()
		return err
	}
	dbHandle = conn
	return nil
}

// 补列与重置扫描游标一同提交；中断后仍能在下次开库重试，绝不清空用量事实。
func migrateUsageColumns(conn *sql.DB) error {
	tx, err := conn.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// 老库补列（SQLite 没有 ADD COLUMN IF NOT EXISTS）：只忽略 duplicate column，
	// 其余错误（锁/只读/损坏）必须暴露，否则后续读写会持续失败且只留一条 warning。
	addedColumn := false
	for _, stmt := range []string{
		`ALTER TABLE usage_events ADD COLUMN turn_ms INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE usage_events ADD COLUMN model_ms INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE usage_events ADD COLUMN ttft_ms INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE usage_events ADD COLUMN status_code INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE usage_events ADD COLUMN transport TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN connection_reuse TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN sent_bytes INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE usage_events ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE usage_events ADD COLUMN account_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN provider TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN owner_kind TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN root_task_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN agent_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN parent_agent_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN depth INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE usage_events ADD COLUMN call_kind TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN request_state TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE usage_events ADD COLUMN usage_estimated INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE usage_sync_state ADD COLUMN prefix_hash TEXT NOT NULL DEFAULT ''`,
	} {
		if _, err := tx.Exec(stmt); err != nil {
			if !strings.Contains(err.Error(), "duplicate column") {
				return err
			}
		} else if strings.Contains(stmt, "usage_events") && !strings.Contains(stmt, "usage_estimated") {
			// usage_estimated 只是新写入时多带一个标记列，历史事实不缺字段，刻意不触发游标清空。
			addedColumn = true
		}
	}
	if addedColumn {
		// 只在新增可回填列时让下次手动刷新重读未变动的 JSONL（按原幂等键更新）。
		if _, err := tx.Exec(`DELETE FROM usage_sync_state`); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// db 取当前连接（仅供测试与诊断；业务路径用 withDB，见下）。
func db() *sql.DB {
	mu.RLock()
	defer mu.RUnlock()
	return dbHandle
}

// withDB 在持有读锁期间执行 fn。Close 的写锁会等所有在飞操作结束，
// 避免「拿到句柄 → 连接被关 → Exec 失败」导致用量事实静默丢失。
func withDB(fn func(*sql.DB) error) error {
	if err := ensureDB(); err != nil {
		return err
	}
	mu.RLock()
	defer mu.RUnlock()
	conn := dbHandle
	if conn == nil {
		return errors.New("统计库已关闭")
	}
	return fn(conn)
}

// eventArgs 与 upsertEventSQL 一一对应，实时单写与扫描批写共用同一列序。
func eventArgs(ev Event) []any {
	return []any{
		ev.ID, ev.SessionID, ev.Ts, ev.Model, ev.ModelAccount, ev.AccountID, ev.Provider,
		ev.PromptTokens, ev.CompletionTokens, ev.TotalTokens, ev.CachedTokens, ev.CacheWriteTokens, ev.ReasoningTokens,
		ev.TurnMs, ev.ModelMs, ev.TtftMs, ev.StatusCode, ev.Transport, ev.ConnectionReuse, ev.SentBytes,
		ev.OwnerKind, ev.RootTaskID, ev.AgentID, ev.ParentAgentID, ev.Depth, ev.CallKind, ev.RequestState, ev.UsageEstimated,
	}
}

func upsertEvent(ev Event) error {
	return withDB(func(conn *sql.DB) error {
		_, err := conn.Exec(upsertEventSQL, eventArgs(ev)...)
		return err
	})
}

// loadEvents 全量读取用量事实，仅供测试与包内诊断核对；面板快照走 usage_daily 日汇总（loadSnapshotDaily）。
func loadEvents() ([]Event, error) {
	events := make([]Event, 0, 256)
	err := withDB(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT id, session_id, ts, model, model_account, account_id, provider,
			prompt_tokens, completion_tokens, total_tokens, cached_tokens, cache_write_tokens, reasoning_tokens,
			turn_ms, model_ms, ttft_ms, status_code, transport, connection_reuse, sent_bytes,
			owner_kind, root_task_id, agent_id, parent_agent_id, depth, call_kind, request_state, usage_estimated
			FROM usage_events`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var ev Event
			if err := rows.Scan(&ev.ID, &ev.SessionID, &ev.Ts, &ev.Model, &ev.ModelAccount, &ev.AccountID, &ev.Provider,
				&ev.PromptTokens, &ev.CompletionTokens, &ev.TotalTokens, &ev.CachedTokens, &ev.CacheWriteTokens, &ev.ReasoningTokens,
				&ev.TurnMs, &ev.ModelMs, &ev.TtftMs, &ev.StatusCode, &ev.Transport, &ev.ConnectionReuse, &ev.SentBytes,
				&ev.OwnerKind, &ev.RootTaskID, &ev.AgentID, &ev.ParentAgentID, &ev.Depth, &ev.CallKind, &ev.RequestState, &ev.UsageEstimated); err != nil {
				return err
			}
			events = append(events, ev)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return events, nil
}

// loadRequestRows 请求日志分页查询：时间倒序（同一毫秒按 id 稳定排序），支持模型/关键字/时间范围筛选。
// 关键字用 instr(lower(...)) 做子串匹配，天然不受 LIKE 通配符（%/_）注入影响。
func loadRequestRows(offset, limit int, filter RequestFilter) ([]RequestRow, int64, error) {
	items := make([]RequestRow, 0, limit)
	var total int64
	where := make([]string, 0, 3)
	args := make([]any, 0, 5)
	if filter.Model != "" {
		where = append(where, `model = ?`)
		args = append(args, filter.Model)
	}
	if filter.Query != "" {
		where = append(where, `(instr(lower(model), lower(?)) > 0
			OR instr(lower(model_account), lower(?)) > 0
			OR instr(lower(provider), lower(?)) > 0)`)
		args = append(args, filter.Query, filter.Query, filter.Query)
	}
	if filter.Kind == "other" {
		where = append(where, `(call_kind = '' OR call_kind NOT IN ('predict', 'title', 'classifier', 'compact', 'advisor'))`)
	} else if filter.Kind != "" {
		where = append(where, `call_kind = ?`)
		args = append(args, filter.Kind)
	}
	if startMs := requestRangeStartMs(filter.Range, time.Now()); startMs > 0 {
		where = append(where, `ts >= ?`)
		args = append(args, startMs)
	}
	whereSQL := ""
	if len(where) > 0 {
		whereSQL = ` WHERE ` + strings.Join(where, ` AND `)
	}
	countArgs := append([]any(nil), args...)
	err := withDB(func(conn *sql.DB) error {
		if err := conn.QueryRow(`SELECT COUNT(*) FROM usage_events`+whereSQL, countArgs...).Scan(&total); err != nil {
			return err
		}
		queryArgs := append(args, limit, offset)
		rows, err := conn.Query(`SELECT ts, model, model_account, account_id, provider,
			prompt_tokens, completion_tokens, cached_tokens, cache_write_tokens, reasoning_tokens,
			model_ms, ttft_ms, status_code, transport, connection_reuse, sent_bytes,
			owner_kind, root_task_id, agent_id, parent_agent_id, depth, call_kind, request_state, usage_estimated
			FROM usage_events`+whereSQL+`
			ORDER BY ts DESC, id DESC
			LIMIT ? OFFSET ?`, queryArgs...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var row RequestRow
			if err := rows.Scan(&row.Ts, &row.Model, &row.ModelAccount, &row.AccountID, &row.Provider,
				&row.PromptTokens, &row.CompletionTokens, &row.CachedTokens, &row.CacheWriteTokens, &row.ReasoningTokens,
				&row.ModelMs, &row.TtftMs, &row.StatusCode, &row.Transport, &row.ConnectionReuse, &row.SentBytes,
				&row.OwnerKind, &row.RootTaskID, &row.AgentID, &row.ParentAgentID, &row.Depth, &row.CallKind, &row.RequestState, &row.UsageEstimated); err != nil {
				return err
			}
			items = append(items, row)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, 0, err
	}
	return items, total, nil
}

// syncState 单个会话日志的增量游标：已消费到哪个字节、上次看到的文件大小与 mtime。
type syncState struct {
	Offset     int64
	Size       int64
	Mtime      int64
	PrefixHash string // offset 前 64 字节的短哈希：识别文件被截断/重写
}

// loadSyncStates 一轮扫描开始前一次性预取全部游标：会话多时避免每文件一次查询。
func loadSyncStates() (map[string]syncState, error) {
	states := make(map[string]syncState, 64)
	err := withDB(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT session_id, byte_offset, file_size, file_mtime, prefix_hash FROM usage_sync_state`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			var st syncState
			if err := rows.Scan(&id, &st.Offset, &st.Size, &st.Mtime, &st.PrefixHash); err != nil {
				return err
			}
			states[id] = st
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return states, nil
}

// saveScanResult 把一批事实与游标放在同一个事务里提交：要么整批可见，要么整批重来。
func saveScanResult(sessionID string, events []Event, offset, size, mtime int64, prefixHash string, now int64) error {
	return withDB(func(conn *sql.DB) error {
		return saveScanResultTx(conn, sessionID, events, offset, size, mtime, prefixHash, now)
	})
}

func saveScanResultTx(conn *sql.DB, sessionID string, events []Event, offset, size, mtime int64, prefixHash string, now int64) error {
	tx, err := conn.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	stmt, err := tx.Prepare(upsertEventSQL)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, ev := range events {
		if _, err := stmt.Exec(eventArgs(ev)...); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`INSERT INTO usage_sync_state
		(session_id, byte_offset, file_size, file_mtime, prefix_hash, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(session_id) DO UPDATE SET
			byte_offset = excluded.byte_offset,
			file_size = excluded.file_size,
			file_mtime = excluded.file_mtime,
			prefix_hash = excluded.prefix_hash,
			updated_at = excluded.updated_at`,
		sessionID, offset, size, mtime, prefixHash, now); err != nil {
		return err
	}
	return tx.Commit()
}

// pruneSyncStates 清掉已不存在的会话游标（被删的会话目录不再回来；
// 误删游标只会让下次全量重读一次，写入幂等所以无害）。
func pruneSyncStates(found map[string]bool) {
	if len(found) == 0 {
		return
	}
	_ = withDB(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT session_id FROM usage_sync_state`)
		if err != nil {
			return err
		}
		stale := make([]string, 0, 4)
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err == nil && !found[id] {
				stale = append(stale, id)
			}
		}
		rows.Close()
		for _, id := range stale {
			_, _ = conn.Exec(`DELETE FROM usage_sync_state WHERE session_id = ?`, id)
		}
		return nil
	})
}

// 预测效果按请求发起时间归集，小时桶与自然日桶在同一事务中更新。
func recordSuggestion(in RecordInput) error {
	switch in.SuggestionEvent {
	case "requested", "shown", "adopted", "dismissed", "direct", "edited", "failed", "filtered", "cancelled", "hidden", "abandoned":
	default:
		return errors.New("未知预测事件")
	}
	if in.Ts <= 0 {
		return errors.New("缺少预测时间")
	}
	var elapsed, chars int64
	if in.SuggestionEvent == "shown" {
		elapsed = min(max(int64(in.ModelMs), 0), 20000)
	}
	if in.SuggestionEvent == "direct" || in.SuggestionEvent == "edited" {
		chars = min(max(in.SavedChars, 0), 80)
	}
	return withDB(func(conn *sql.DB) error {
		at := time.UnixMilli(in.Ts)
		hour := time.Date(at.Year(), at.Month(), at.Day(), at.Hour(), 0, 0, 0, at.Location()).UnixMilli()
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		const increment = ` ON CONFLICT DO UPDATE SET n=n+1,elapsed=elapsed+excluded.elapsed,chars=chars+excluded.chars`
		if _, err := tx.Exec(`INSERT INTO suggestion_daily VALUES(?,?,1,?,?)`+increment, at.Format(dayLayout), in.SuggestionEvent, elapsed, chars); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO suggestion_hourly VALUES(?,?,1,?,?)`+increment, hour, in.SuggestionEvent, elapsed, chars); err != nil {
			return err
		}
		return tx.Commit()
	})
}
