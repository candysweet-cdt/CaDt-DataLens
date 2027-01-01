// rollup.go：日汇总表 usage_daily 与触发器——把「打开面板全表扫 14 万行逐行聚合」改成读几百行日汇总。
//
// 为什么用 SQLite 触发器而不是 Go 代码同步累加：
//   - 写入有实时上报（upsertEvent 单条自提交）与 JSONL 回填（saveScanResultTx 批量事务）两条路，
//     触发器在数据库层随同一事务自动覆盖 INSERT / UPSERT 冲突更新 / DELETE，任何写路径都不会漏记或双记；
//   - 读取只扫 usage_daily（个人量级约几百行），首屏快照毫秒级返回；事实表仍是唯一真源。
package usagestats

import (
	"database/sql"
	"time"
)

func rollupEffectiveTokens(col string) string {
	return "CASE WHEN " + col + ".total_tokens > 0 THEN " + col + ".total_tokens ELSE MAX(0, " + col + ".prompt_tokens + " + col + ".completion_tokens) END"
}

func rollupBucketWhere(col string) string {
	return "day_key = date(" + col + ".ts / 1000, 'unixepoch', 'localtime') AND model = " + col + ".model" +
		" AND account_id = " + col + ".account_id AND model_account = " + col + ".model_account AND call_kind = " + col + ".call_kind"
}

const rollupTableSQL = `
CREATE TABLE IF NOT EXISTS usage_daily (
	day_key TEXT NOT NULL,
	model TEXT NOT NULL DEFAULT '',
	account_id TEXT NOT NULL DEFAULT '',
	model_account TEXT NOT NULL DEFAULT '',
	call_kind TEXT NOT NULL DEFAULT '',
	tokens INTEGER NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	requests INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day_key, model, account_id, model_account, call_kind)
) WITHOUT ROWID`

func rollupTriggerStatements() []string {
	upsertDay := func(col string) string {
		return `INSERT INTO usage_daily (day_key, model, account_id, model_account, call_kind, tokens, input_tokens, output_tokens, requests)
			VALUES (date(` + col + `.ts / 1000, 'unixepoch', 'localtime'), ` + col + `.model, ` + col + `.account_id, ` + col + `.model_account, ` + col + `.call_kind, ` + rollupEffectiveTokens(col) + `, ` + col + `.prompt_tokens, ` + col + `.completion_tokens, 1)
			ON CONFLICT(day_key, model, account_id, model_account, call_kind) DO UPDATE SET
				tokens = usage_daily.tokens + excluded.tokens,
				input_tokens = usage_daily.input_tokens + excluded.input_tokens,
				output_tokens = usage_daily.output_tokens + excluded.output_tokens,
				requests = usage_daily.requests + 1;`
	}
	subtractDay := func(col string) string {
		return `UPDATE usage_daily SET tokens = tokens - ` + rollupEffectiveTokens(col) + `, input_tokens = input_tokens - ` + col + `.prompt_tokens,
			output_tokens = output_tokens - ` + col + `.completion_tokens, requests = requests - 1 WHERE ` + rollupBucketWhere(col) + `;`
	}
	cleanupDay := func(col string) string {
		return `DELETE FROM usage_daily WHERE ` + rollupBucketWhere(col) + ` AND requests <= 0;`
	}
	return []string{
		`DROP TRIGGER IF EXISTS usage_daily_ai`,
		`DROP TRIGGER IF EXISTS usage_daily_ad`,
		`DROP TRIGGER IF EXISTS usage_daily_au`,
		`CREATE TRIGGER usage_daily_ai AFTER INSERT ON usage_events BEGIN ` + upsertDay("NEW") + ` END`,
		`CREATE TRIGGER usage_daily_ad AFTER DELETE ON usage_events BEGIN ` + subtractDay("OLD") + ` ` + cleanupDay("OLD") + ` END`,
		`CREATE TRIGGER usage_daily_au AFTER UPDATE ON usage_events BEGIN ` + subtractDay("OLD") + ` ` + upsertDay("NEW") + ` ` + cleanupDay("OLD") + ` END`,
	}
}

// ensureUsageDailyLocked 确保 usage_daily 与触发器存在；首次创建时在同一个事务里回填历史事实。
// 每次开库 DROP+CREATE 触发器（毫秒级），保证触发器 SQL 随二进制版本升级即时生效。
func ensureUsageDailyLocked(conn *sql.DB) error {
	var tableName string
	err := conn.QueryRow(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_daily'`).Scan(&tableName)
	tableExists := err == nil
	if err != nil && err != sql.ErrNoRows {
		return err
	}

	tx, err := conn.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(rollupTableSQL); err != nil {
		return err
	}
	for _, stmt := range rollupTriggerStatements() {
		if _, err := tx.Exec(stmt); err != nil {
			return err
		}
	}
	if !tableExists {
		// 日界用 SQLite localtime（与 Go time.Local 同源，含历史夏令时偏移）；token 口径与 effectiveTotal 一致。
		if _, err := tx.Exec(`INSERT INTO usage_daily
			(day_key, model, account_id, model_account, call_kind, tokens, input_tokens, output_tokens, requests)
			SELECT date(ts / 1000, 'unixepoch', 'localtime'), model, account_id, model_account, call_kind,
				SUM(` + rollupEffectiveTokens("usage_events") + `), SUM(prompt_tokens), SUM(completion_tokens), COUNT(*)
			FROM usage_events
			GROUP BY 1, 2, 3, 4, 5`); err != nil {
			return err
		}
	}
	return tx.Commit()
}

type dailyRollupRow struct {
	day         string
	model       string
	accountID   string
	accountName string
	callKind    string
	tokens      int64
	input       int64
	output      int64
	requests    int
}

// loadSnapshotDaily 从 usage_daily（数百行）装配快照；不再从 usage_events 全表拉 25 列逐行 Scan。
// 例外：24h 滚动窗口跨自然日，日汇总表给不出按 ts 过滤的窗口，改从 usage_events 取窗口内的行
// （走 idx_usage_events_ts）。
func loadSnapshotDaily(rangeKey string) (Snapshot, error) {
	return loadSnapshotDailyAt(rangeKey, time.Now())
}

func loadSnapshotDailyAt(rangeKey string, now time.Time) (Snapshot, error) {
	loc := now.Location()
	nowMs := now.UnixMilli()
	win := snapshotWindow(rangeKey, now)
	var rows []dailyRollupRow
	var windowEvents []Event
	var suggestions map[string]int64
	var reviews []suggestionReview
	var longestTurn int64
	var totalSessions int
	var spanRows map[string][2]int64

	err := withDB(func(conn *sql.DB) error {
		// 同一读事务取多份聚合，避免并发上报插入在两次 SELECT 之间造成指标互相错位。
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		r, err := tx.Query(`SELECT day_key, model, account_id, model_account, call_kind, tokens, input_tokens, output_tokens, requests FROM usage_daily`)
		if err != nil {
			return err
		}
		for r.Next() {
			var item dailyRollupRow
			if err := r.Scan(&item.day, &item.model, &item.accountID, &item.accountName, &item.callKind, &item.tokens, &item.input, &item.output, &item.requests); err != nil {
				_ = r.Close()
				return err
			}
			rows = append(rows, item)
		}
		if err := r.Close(); err != nil {
			return err
		}
		if err := r.Err(); err != nil {
			return err
		}
		// 24h 滚动窗口：usage_daily 只有日粒度，窗口跨自然日（含昨天若干小时），只能从事实表取
		// 窗口内的行（走 idx_usage_events_ts）——小时桶与模型 / 账号 / 用途聚合都由这批行算，
		// 口径与纯事件路径 buildSnapshot 同源。异常时间戳（> now）与 buildSnapshot 一样收敛到当前时刻。
		if win.rolling {
			wr, err := tx.Query(`SELECT ts, model, account_id, model_account, call_kind, prompt_tokens, completion_tokens, total_tokens
				FROM usage_events WHERE ts >= ?`, win.startMs)
			if err != nil {
				return err
			}
			for wr.Next() {
				var ev Event
				if err := wr.Scan(&ev.Ts, &ev.Model, &ev.AccountID, &ev.ModelAccount, &ev.CallKind, &ev.PromptTokens, &ev.CompletionTokens, &ev.TotalTokens); err != nil {
					_ = wr.Close()
					return err
				}
				if ev.Ts > nowMs {
					ev.Ts = nowMs
				}
				windowEvents = append(windowEvents, ev)
			}
			if err := wr.Close(); err != nil {
				return err
			}
			if err := wr.Err(); err != nil {
				return err
			}
		}
		if err := tx.QueryRow(`SELECT COALESCE(MAX(turn_ms), 0) FROM usage_events`).Scan(&longestTurn); err != nil {
			return err
		}
		if err := tx.QueryRow(`SELECT COUNT(DISTINCT session_id) FROM usage_events WHERE session_id != ''`).Scan(&totalSessions); err != nil {
			return err
		}
		if longestTurn == 0 {
			// 旧数据没有 turn_ms 时才回退算会话首末跨度（常规情况最长单轮已有 turn_ms，省掉这次分组扫描）。
			spanRows = make(map[string][2]int64)
			sr, err := tx.Query(`SELECT session_id, MIN(ts), MAX(ts) FROM usage_events WHERE session_id != '' GROUP BY session_id`)
			if err != nil {
				return err
			}
			for sr.Next() {
				var sid string
				var lo, hi int64
				if err := sr.Scan(&sid, &lo, &hi); err != nil {
					_ = sr.Close()
					return err
				}
				spanRows[sid] = [2]int64{lo, hi}
			}
			if err := sr.Close(); err != nil {
				return err
			}
			if err := sr.Err(); err != nil {
				return err
			}
		}
		// 旧日汇总无法还原请求小时，滚动窗口只读小时桶，起点与 usage_events 一致。
		var stats *sql.Rows
		if win.rolling {
			stats, err = tx.Query(`SELECT kind,sum(n),sum(elapsed),sum(chars) FROM suggestion_hourly WHERE hour_ms >= ? GROUP BY kind`, win.startMs)
		} else {
			stats, err = tx.Query(`SELECT kind,sum(n),sum(elapsed),sum(chars) FROM suggestion_daily WHERE day_key BETWEEN ? AND ? GROUP BY kind`, win.startDay.Format(dayLayout), now.Format(dayLayout))
		}
		if err != nil {
			return err
		}
		defer stats.Close()
		for stats.Next() {
			var kind string
			var n, elapsed, chars int64
			if err := stats.Scan(&kind, &n, &elapsed, &chars); err != nil {
				return err
			}
			if suggestions == nil {
				suggestions = make(map[string]int64)
			}
			suggestions[kind] = n
			suggestions["elapsed"] += elapsed
			suggestions["chars"] += chars
		}
		if err := stats.Err(); err != nil {
			return err
		}
		reviews, err = readSuggestionReviews(tx, win, nowMs)
		if err != nil {
			return err
		}
		return tx.Commit()
	})
	if err != nil {
		return Snapshot{}, err
	}

	acc := newSnapshotAccum()
	acc.longestTurn = longestTurn
	startDayKey := win.startDay.Format(dayLayout)
	for _, item := range rows {
		acc.addHistory(item.day, item.model, item.tokens, item.requests)
		if !win.rolling && item.day >= startDayKey {
			acc.addRange(item.day, item.model, item.accountID, item.accountName, item.callKind, item.tokens, item.input, item.output, item.requests)
		}
	}
	for _, ev := range windowEvents {
		tokens := effectiveTotal(ev)
		day := dayKey(ev.Ts, loc)
		acc.addRange(day, ev.Model, ev.AccountID, ev.ModelAccount, ev.CallKind, tokens, ev.PromptTokens, ev.CompletionTokens, 1)
		acc.addHourBucket(ev.Ts, ev.Model, tokens, loc)
	}
	if spanRows != nil {
		for sid, span := range spanRows {
			lo, hi := span[0], span[1]
			if lo > nowMs {
				lo = nowMs
			}
			if hi > nowMs {
				hi = nowMs
			}
			acc.sessionSpan[sid] = [2]int64{lo, hi}
		}
	}
	snap := assembleSnapshot(acc, win, now)
	// 会话数始终取 SQL 的 COUNT(DISTINCT session_id)（spanRows 为空时 sessionSpan 也是按此口径构建的）。
	snap.Summary.TotalSessions = totalSessions
	snap.Suggestions = suggestions
	snap.Reviews = reviews
	return snap, nil
}
