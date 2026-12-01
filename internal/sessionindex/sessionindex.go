// Package sessionindex：AI 会话搜索的派生 SQLite 索引（JSONL 是唯一真源，可随时重建）。
// AppDataDir 由宿主（main）注入；Store 只要求 List / Read 两个只读能力。
package sessionindex

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"datalens/internal/appdata"

	_ "modernc.org/sqlite"
)

// AI 会话搜索索引：JSONL 仍是唯一真源，这里只保存可重建的检索副本。
// 首次搜索时才创建 DB；之后每次写会话只标脏，下一次搜索按会话重建。
const (
	aiIndexFileName  = "ai-index.db"
	aiIndexTextLimit = 200000 // 单条消息入索引的字符上限
)

type SearchHit struct {
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	// Group 会话自定义分组（工作区内归类）；空 = 未分组。来自派生索引的 sessions.group_name。
	Group     string `json:"group,omitempty"`
	Role      string `json:"role"`
	Name      string `json:"name"`
	Mid       string `json:"mid"`
	LiveIndex int    `json:"liveIndex"`
	Snippet   string `json:"snippet"`
	Kind      string `json:"kind"`
	Ts        int64  `json:"ts,omitempty"`
}

type IndexStats struct {
	Exists    bool  `json:"exists"`
	Sessions  int   `json:"sessions"`
	Messages  int   `json:"messages"`
	Dirty     int   `json:"dirty"`
	Bytes     int64 `json:"bytes"`
	Trigram   bool  `json:"trigram"`
	IndexedAt int64 `json:"indexedAt"`
}

// Store 是索引重建需要的最小会话存储能力（internal/sessionstore 的 Store 满足它）。
type Store interface {
	List() ([]string, error)
	Read(id string) (string, error)
}

// ArchiveSource 是可选的归档 sidecar 读能力（internal/sessionstore.Store 实现）。
// vacuum 把归档消息搬进 sidecar 后主文件不再含归档正文；索引扫描按「sidecar 在前、
// 主文件在后」拼接（归档事件带 a:1，重放后落 archived 桶，与时间序一致），
// 归档正文得以继续入索引（与 HEAD 前的「扫主文件全文含归档」同口径；消息级搜索
// 仍按 live_index>=0 过滤，与既有行为一致——归档行只进索引计数，不进搜索结果）。
type ArchiveSource interface {
	ReadArchiveAll(id string) (string, error)
}

type aiIndexMessage struct {
	Mid  string
	Role string
	Name string
	Ts   int64
	Text string
}

// Index 是派生搜索索引的实例：库路径、SQLite 句柄、trigram 标记与互斥都在这里。
//
// 迁移前这些是包级全局（一个 db 变量 + AppDataDir 钩子）：同进程只能有一份，
// 测试之间会互相串，换工作区/换根就得重建。现在由根壳构造一个实例并注入。
type Index struct {
	root    string // 应用数据根（库文件在它下面的 aiIndexFileName）
	mu      sync.Mutex
	db      *sql.DB
	dbPath  string
	trigram bool
}

// NewIndex 构造索引实例。root 为空表示「定位不到应用数据目录」，各入口按空索引处理。
func NewIndex(root string) *Index { return &Index{root: root} }

// Path 返回索引库路径；根目录为空时返回空串。
func (x *Index) Path() string {
	if x == nil || x.root == "" {
		return ""
	}
	return filepath.Join(x.root, aiIndexFileName)
}

func (x *Index) Exists() bool {
	path := x.Path()
	if path == "" {
		return false
	}
	_, err := os.Stat(path)
	return err == nil
}

func (x *Index) database() (*sql.DB, error) {
	path := x.Path()
	if path == "" {
		return nil, appdata.ErrNoRoot
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.db != nil && x.dbPath == path {
		return x.db, nil
	}
	if x.db != nil {
		_ = x.db.Close()
		x.db = nil
	}
	db, trigram, err := openSessionIndex(path)
	if err != nil {
		return nil, err
	}
	x.db = db
	x.dbPath = path
	x.trigram = trigram
	return db, nil
}

func openSessionIndex(path string) (*sql.DB, bool, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, false, err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, false, err
	}
	// 单连接串行化本进程内的索引读写；跨进程由 busy_timeout + WAL 处理。
	db.SetMaxOpenConns(1)
	_ = db.QueryRow("PRAGMA busy_timeout=5000").Scan(new(int))
	_ = db.QueryRow("PRAGMA journal_mode=WAL").Scan(new(string))
	_ = db.QueryRow("PRAGMA synchronous=NORMAL").Scan(new(string))
	if err := ensureSessionIndexSchema(db); err != nil {
		db.Close()
		return nil, false, err
	}
	trigram := false
	var ddl string
	if err := db.QueryRow("SELECT sql FROM sqlite_master WHERE type='table' AND name='ai_messages_fts'").Scan(&ddl); err == nil {
		trigram = strings.Contains(strings.ToLower(ddl), "trigram")
	}
	return db, trigram, nil
}

func ensureSessionIndexSchema(db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL DEFAULT '',
			workspace TEXT NOT NULL DEFAULT '',
			group_name TEXT NOT NULL DEFAULT '',
			updated_at INTEGER NOT NULL DEFAULT 0,
			archived_at INTEGER NOT NULL DEFAULT 0,
			message_count INTEGER NOT NULL DEFAULT 0,
			archived_count INTEGER NOT NULL DEFAULT 0,
			dirty INTEGER NOT NULL DEFAULT 1,
			indexed_at INTEGER NOT NULL DEFAULT 0
		)`,
		`CREATE TABLE IF NOT EXISTS messages (
			session_id TEXT NOT NULL,
			live_index INTEGER NOT NULL,
			mid TEXT NOT NULL DEFAULT '',
			role TEXT NOT NULL DEFAULT '',
			name TEXT NOT NULL DEFAULT '',
			ts INTEGER NOT NULL DEFAULT 0,
			text TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE INDEX IF NOT EXISTS idx_ai_messages_session ON messages(session_id, live_index)`,
	}
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			return err
		}
	}
	// 旧库没有 group_name 列：幂等迁移（照 internal/usagestats 的先例，只吞 duplicate column）。
	// 索引是可随时重建的派生库，这里就地补列避免整库重建。
	if _, err := db.Exec(`ALTER TABLE sessions ADD COLUMN group_name TEXT NOT NULL DEFAULT ''`); err != nil &&
		!strings.Contains(err.Error(), "duplicate column") {
		return err
	}
	if _, err := db.Exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ai_messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='trigram')`); err != nil {
		// 旧版 SQLite 没有 trigram tokenizer 时退回默认分词，搜索会自动走 LIKE 兜底。
		if _, err2 := db.Exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ai_messages_fts USING fts5(text, content='messages', content_rowid='rowid')`); err2 != nil {
			return err2
		}
	}
	triggers := []string{
		`CREATE TRIGGER IF NOT EXISTS ai_messages_ai AFTER INSERT ON messages BEGIN
			INSERT INTO ai_messages_fts(rowid, text) VALUES (new.rowid, new.text);
		END`,
		`CREATE TRIGGER IF NOT EXISTS ai_messages_ad AFTER DELETE ON messages BEGIN
			INSERT INTO ai_messages_fts(ai_messages_fts, rowid, text) VALUES('delete', old.rowid, old.text);
		END`,
		`CREATE TRIGGER IF NOT EXISTS ai_messages_au AFTER UPDATE ON messages BEGIN
			INSERT INTO ai_messages_fts(ai_messages_fts, rowid, text) VALUES('delete', old.rowid, old.text);
			INSERT INTO ai_messages_fts(rowid, text) VALUES (new.rowid, new.text);
		END`,
	}
	for _, stmt := range triggers {
		if _, err := db.Exec(stmt); err != nil {
			return err
		}
	}
	return nil
}

// replayIndexEvents 只做检索需要的轻量重放：msg / truncate / archive / reset。
func replayIndexEvents(raw string) (live, archived []aiIndexMessage) {
	var state indexReplayState
	for _, line := range strings.Split(raw, "\n") {
		state.applyLine(line)
	}
	return state.live, state.archived
}

// indexReplayState 把重放状态抽出来，供主文件与 sidecar 两段拼接续放
// （vacuum 之后归档正文只在 sidecar，索引必须把两段按时间序接起来）。
type indexReplayState struct {
	live     []aiIndexMessage
	archived []aiIndexMessage
}

// applyLine 处理单行（原 replayIndexEvents 循环体逐字搬移，live/archived 换成状态字段）。
func (st *indexReplayState) applyLine(line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	var event struct {
		T    string `json:"t"`
		A    int    `json:"a"`
		Mid  string `json:"mid"`
		Keep int    `json:"keep"`
		M    *struct {
			Role      string `json:"role"`
			Content   string `json:"content"`
			Reasoning string `json:"reasoning"`
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
			Ts        int64  `json:"ts"`
		} `json:"m"`
	}
	if json.Unmarshal([]byte(line), &event) != nil {
		return
	}
	switch event.T {
	case "msg":
		if event.M == nil {
			return
		}
		parts := make([]string, 0, 4)
		if event.M.Content != "" {
			parts = append(parts, event.M.Content)
		}
		if event.M.Reasoning != "" {
			parts = append(parts, event.M.Reasoning)
		}
		if event.M.Name != "" {
			parts = append(parts, event.M.Name)
		}
		if event.M.Arguments != "" {
			parts = append(parts, event.M.Arguments)
		}
		text := strings.TrimSpace(strings.Join(parts, "\n"))
		if text == "" {
			return
		}
		if runes := []rune(text); len(runes) > aiIndexTextLimit {
			text = string(runes[:aiIndexTextLimit])
		}
		message := aiIndexMessage{Mid: event.Mid, Role: event.M.Role, Name: event.M.Name, Ts: event.M.Ts, Text: text}
		if event.A == 1 {
			st.archived = append(st.archived, message)
		} else {
			st.live = append(st.live, message)
		}
	case "truncate":
		keep := event.Keep
		if keep < 0 {
			keep = 0
		}
		if keep < len(st.live) {
			st.live = st.live[:keep]
		}
	case "archive":
		keep := event.Keep
		if keep < 0 {
			keep = 0
		}
		if keep > len(st.live) {
			keep = len(st.live)
		}
		st.archived = append(st.archived, st.live[:keep]...)
		st.live = append([]aiIndexMessage(nil), st.live[keep:]...)
	case "reset":
		st.live = nil
		st.archived = nil
	}
}

func indexSessionLog(db *sql.DB, id, raw string) error {
	live, archived := replayIndexEvents(raw)
	return indexSessionReplay(db, id, live, archived)
}

// stitchedReplayFromStore 从 Store 读正文并（可选）拼接归档 sidecar 完成两段重放：
// sidecar 在前（归档时间序更早）、主文件在后。sidecar 读不到时退回只扫主文件
// （与「Read 失败静默跳过」同级的尽力而为，不拖垮整个索引同步）。
func stitchedReplayFromStore(store Store, id string) (indexReplayState, error) {
	var state indexReplayState
	mainRaw, err := store.Read(id)
	if err != nil {
		return state, err
	}
	if src, ok := store.(ArchiveSource); ok {
		if archiveRaw, arcErr := src.ReadArchiveAll(id); arcErr == nil && archiveRaw != "" {
			for _, line := range strings.Split(archiveRaw, "\n") {
				state.applyLine(line)
			}
		}
	}
	for _, line := range strings.Split(mainRaw, "\n") {
		state.applyLine(line)
	}
	return state, nil
}

// indexSessionReplay 把重放结果写入索引（DELETE 后重插，归档行 live_index=-1）。
func indexSessionReplay(db *sql.DB, id string, live, archived []aiIndexMessage) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM messages WHERE session_id=?`, id); err != nil {
		_ = tx.Rollback()
		return err
	}
	stmt, err := tx.Prepare(`INSERT INTO messages(session_id, live_index, mid, role, name, ts, text) VALUES(?,?,?,?,?,?,?)`)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	for index, message := range live {
		if _, err := stmt.Exec(id, index, message.Mid, message.Role, message.Name, message.Ts, message.Text); err != nil {
			stmt.Close()
			_ = tx.Rollback()
			return err
		}
	}
	for _, message := range archived {
		if _, err := stmt.Exec(id, -1, message.Mid, message.Role, message.Name, message.Ts, message.Text); err != nil {
			stmt.Close()
			_ = tx.Rollback()
			return err
		}
	}
	stmt.Close()
	if _, err := tx.Exec(`UPDATE sessions SET message_count=?, archived_count=?, dirty=0, indexed_at=? WHERE id=?`,
		len(live), len(archived), time.Now().UnixMilli(), id); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

type aiIndexMeta struct {
	ID            string `json:"id"`
	Title         string `json:"title"`
	Workspace     string `json:"workspace"`
	Group         string `json:"group"`
	UpdatedAt     int64  `json:"updatedAt"`
	ArchivedAt    int64  `json:"archivedAt"`
	MessageCount  int    `json:"messageCount"`
	ArchivedCount int    `json:"archivedCount"`
}

func syncSessionIndex(db *sql.DB, store Store) error {
	metas, err := store.List()
	if err != nil {
		return err
	}
	seen := make(map[string]bool, len(metas))
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	for _, raw := range metas {
		var meta aiIndexMeta
		if json.Unmarshal([]byte(raw), &meta) != nil || meta.ID == "" {
			continue
		}
		seen[meta.ID] = true
		if _, err := tx.Exec(`INSERT INTO sessions(id, title, workspace, group_name, updated_at, archived_at, message_count, archived_count, dirty, indexed_at)
			VALUES(?,?,?,?,?,?,?,?,1,0)
			ON CONFLICT(id) DO UPDATE SET
				title=excluded.title, workspace=excluded.workspace, group_name=excluded.group_name, updated_at=excluded.updated_at,
				archived_at=excluded.archived_at`,
			meta.ID, meta.Title, meta.Workspace, meta.Group, meta.UpdatedAt, meta.ArchivedAt, meta.MessageCount, meta.ArchivedCount); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	rows, err := tx.Query(`SELECT id FROM sessions`)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	stale := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			_ = tx.Rollback()
			return err
		}
		if !seen[id] {
			stale = append(stale, id)
		}
	}
	rows.Close()
	for _, id := range stale {
		if _, err := tx.Exec(`DELETE FROM messages WHERE session_id=?`, id); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM sessions WHERE id=?`, id); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}

	rows, err = db.Query(`SELECT id FROM sessions WHERE dirty=1 ORDER BY updated_at DESC`)
	if err != nil {
		return err
	}
	dirtyIDs := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		dirtyIDs = append(dirtyIDs, id)
	}
	rows.Close()
	for _, id := range dirtyIDs {
		state, err := stitchedReplayFromStore(store, id)
		if err != nil {
			continue
		}
		if err := indexSessionReplay(db, id, state.live, state.archived); err != nil {
			return err
		}
	}
	return nil
}

// foldIndex 在 text 原文上做大小写不敏感定位，返回命中区间的字节偏移 [start, end)，未命中 ok=false。
//
// 不能拿 strings.ToLower(text) 的偏移去切 text：个别 rune 小写后会变长（U+023A Ⱥ 2 字节 → U+2C65 ⱥ
// 3 字节），两者的字节偏移空间不一致——偏移可能大于 len(text) 直接 panic，即使不越界也会切出非法
// UTF-8 或错位高亮。所以按 rune 逐位比较归约值（等价于原来的 ToLower 比较），偏移由原文的 rune
// 起始字节位置算出，永远落在 rune 边界上。
func foldIndex(text, query string) (int, int, bool) {
	qRunes := []rune(query)
	if len(qRunes) == 0 {
		return 0, 0, false
	}
	tRunes := []rune(text)
	if len(tRunes) < len(qRunes) {
		return 0, 0, false
	}
	// offsets[i] = 第 i 个 rune 在 text 中的起始字节位置（取自原串的 range，非法字节也逐字节成 rune）
	offsets := make([]int, 0, len(tRunes)+1)
	for i := range text {
		offsets = append(offsets, i)
	}
	offsets = append(offsets, len(text))
	if len(offsets) != len(tRunes)+1 {
		return 0, 0, false // 理论不可达：[]rune 与 range 的 rune 切分一致
	}
	for i := 0; i+len(qRunes) <= len(tRunes); i++ {
		matched := true
		for j, qr := range qRunes {
			if unicode.ToLower(tRunes[i+j]) != unicode.ToLower(qr) {
				matched = false
				break
			}
		}
		if matched {
			return offsets[i], offsets[i+len(qRunes)], true
		}
	}
	return 0, 0, false
}

func makeSearchSnippet(text, query string, radius int) string {
	pos, matchEnd, ok := foldIndex(text, query)
	if !ok {
		runes := []rune(text)
		if len(runes) > radius*2 {
			runes = runes[:radius*2]
		}
		return string(runes)
	}
	start := pos - radius
	if start < 0 {
		start = 0
	}
	for start > 0 && !utf8.RuneStart(text[start]) {
		start--
	}
	end := matchEnd + radius
	if end > len(text) {
		end = len(text)
	}
	for end < len(text) && !utf8.RuneStart(text[end]) {
		end++
	}
	prefix := "…"
	if start == 0 {
		prefix = ""
	}
	suffix := "…"
	if end >= len(text) {
		suffix = ""
	}
	return prefix + text[start:pos] + "\x01" + text[pos:matchEnd] + "\x02" + text[matchEnd:end] + suffix
}

func searchSessionIndex(db *sql.DB, trigram bool, query string, limit int) ([]SearchHit, error) {
	hits := make([]SearchHit, 0, limit)
	rows, err := db.Query(`SELECT id, title, group_name FROM sessions WHERE instr(lower(title), lower(?)) > 0 ORDER BY updated_at DESC LIMIT ?`, query, limit)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id, title, groupName string
		if err := rows.Scan(&id, &title, &groupName); err != nil {
			rows.Close()
			return nil, err
		}
		hits = append(hits, SearchHit{SessionID: id, Title: title, Group: groupName, LiveIndex: -1, Kind: "title"})
	}
	rows.Close()
	if len(hits) >= limit {
		return hits, nil
	}
	remaining := limit - len(hits)
	useFTS := trigram && utf8.RuneCountInString(query) >= 3
	if useFTS {
		match := `"` + strings.ReplaceAll(query, `"`, `""`) + `"`
		rows, err = db.Query(`SELECT m.session_id, s.title, s.group_name, m.role, m.name, m.mid, m.live_index,
			snippet(ai_messages_fts, 0, char(1), char(2), '…', 32)
			FROM ai_messages_fts
			JOIN messages m ON m.rowid = ai_messages_fts.rowid
			JOIN sessions s ON s.id = m.session_id
			WHERE ai_messages_fts MATCH ? AND m.live_index >= 0
			ORDER BY bm25(ai_messages_fts) LIMIT ?`, match, remaining)
	} else {
		rows, err = db.Query(`SELECT m.session_id, s.title, s.group_name, m.role, m.name, m.mid, m.live_index, m.text
			FROM messages m JOIN sessions s ON s.id = m.session_id
			WHERE m.live_index >= 0 AND instr(lower(m.text), lower(?)) > 0
			ORDER BY s.updated_at DESC, m.live_index DESC LIMIT ?`, query, remaining)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var hit SearchHit
		var snippet string
		if err := rows.Scan(&hit.SessionID, &hit.Title, &hit.Group, &hit.Role, &hit.Name, &hit.Mid, &hit.LiveIndex, &snippet); err != nil {
			return nil, err
		}
		if !useFTS {
			snippet = makeSearchSnippet(snippet, query, 60)
		}
		hit.Snippet = snippet
		hit.Kind = "message"
		hits = append(hits, hit)
	}
	return hits, rows.Err()
}

// ---------- 写路径钩子（索引未创建时零开销） ----------

func (x *Index) MarkDirty(id string) {
	if !x.Exists() {
		return
	}
	db, err := x.database()
	if err != nil {
		return
	}
	_, _ = db.Exec(`INSERT INTO sessions(id, dirty, indexed_at) VALUES(?,1,0)
		ON CONFLICT(id) DO UPDATE SET dirty=1`, id)
}

func (x *Index) UpdateMeta(id, metaJSON string) {
	if !x.Exists() {
		return
	}
	db, err := x.database()
	if err != nil {
		return
	}
	var meta aiIndexMeta
	if json.Unmarshal([]byte(metaJSON), &meta) != nil || meta.ID == "" {
		return
	}
	_, _ = db.Exec(`INSERT INTO sessions(id, title, workspace, group_name, updated_at, archived_at, message_count, archived_count, dirty, indexed_at)
		VALUES(?,?,?,?,?,?,?,?,1,0)
		ON CONFLICT(id) DO UPDATE SET
			title=excluded.title, workspace=excluded.workspace, group_name=excluded.group_name, updated_at=excluded.updated_at,
			archived_at=excluded.archived_at, message_count=excluded.message_count,
			archived_count=excluded.archived_count`,
		id, meta.Title, meta.Workspace, meta.Group, meta.UpdatedAt, meta.ArchivedAt, meta.MessageCount, meta.ArchivedCount)
}

func (x *Index) Delete(id string) {
	if !x.Exists() {
		return
	}
	db, err := x.database()
	if err != nil {
		return
	}
	tx, err := db.Begin()
	if err != nil {
		return
	}
	_, _ = tx.Exec(`DELETE FROM messages WHERE session_id=?`, id)
	_, _ = tx.Exec(`DELETE FROM sessions WHERE id=?`, id)
	_ = tx.Commit()
}

func (x *Index) Clear() {
	if !x.Exists() {
		return
	}
	db, err := x.database()
	if err != nil {
		return
	}
	tx, err := db.Begin()
	if err != nil {
		return
	}
	_, _ = tx.Exec(`DELETE FROM messages`)
	_, _ = tx.Exec(`DELETE FROM sessions`)
	_ = tx.Commit()
}

// ---------- 全局搜索接入：仅未归档会话，详细 / 简要两档（global-search 面板用） ----------

const (
	aiScopedSearchMaxLimit   = 100
	aiScopedSearchBriefScan  = int64(32) << 20 // 简要模式逐行扫描的总字节上限，封顶内存
	aiScopedSearchSyncBudget = 1500 * time.Millisecond
	aiScopedSearchTimeBudget = 3 * time.Second // 整次搜索的墙钟上限
)

// ScopedSearchResult 全局搜索「搜索 AI 会话」的结果集；
// Truncated 表示因条数 / 字节 / 时长预算提前截断。
type ScopedSearchResult struct {
	Hits      []SearchHit `json:"hits"`
	Truncated bool        `json:"truncated"`
	Brief     bool        `json:"brief"`
}

// syncSessionIndexBudgeted 带时长预算的脏会话重建：超过预算就停下，
// 剩下的会话等下次搜索继续（dirty 标记仍在）。
func syncSessionIndexBudgeted(db *sql.DB, store Store, maxWait time.Duration) error {
	deadline := time.Now().Add(maxWait)
	metas, err := store.List()
	if err != nil {
		return err
	}
	seen := make(map[string]bool, len(metas))
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	for _, raw := range metas {
		var meta aiIndexMeta
		if json.Unmarshal([]byte(raw), &meta) != nil || meta.ID == "" {
			continue
		}
		seen[meta.ID] = true
		if _, err := tx.Exec(`INSERT INTO sessions(id, title, workspace, group_name, updated_at, archived_at, message_count, archived_count, dirty, indexed_at)
			VALUES(?,?,?,?,?,?,?,?,1,0)
			ON CONFLICT(id) DO UPDATE SET
				title=excluded.title, workspace=excluded.workspace, group_name=excluded.group_name, updated_at=excluded.updated_at,
				archived_at=excluded.archived_at`,
			meta.ID, meta.Title, meta.Workspace, meta.Group, meta.UpdatedAt, meta.ArchivedAt, meta.MessageCount, meta.ArchivedCount); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	rows, err := tx.Query(`SELECT id FROM sessions`)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	stale := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			_ = tx.Rollback()
			return err
		}
		if !seen[id] {
			stale = append(stale, id)
		}
	}
	rows.Close()
	for _, id := range stale {
		if _, err := tx.Exec(`DELETE FROM messages WHERE session_id=?`, id); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM sessions WHERE id=?`, id); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}

	rows, err = db.Query(`SELECT id FROM sessions WHERE dirty=1 ORDER BY updated_at DESC`)
	if err != nil {
		return err
	}
	dirtyIDs := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		dirtyIDs = append(dirtyIDs, id)
	}
	rows.Close()
	for _, id := range dirtyIDs {
		if time.Now().After(deadline) {
			return nil
		}
		state, err := stitchedReplayFromStore(store, id)
		if err != nil {
			continue
		}
		if err := indexSessionReplay(db, id, state.live, state.archived); err != nil {
			return err
		}
	}
	return nil
}

// briefSessionSearchHit 简要模式的流式游标：只保留「当前轮的最后一条 assistant」，
// 轮结束（下一条 user / 换会话 / 扫描结束）时才判定它是否命中。
type briefSessionWalk struct {
	sessionID string
	title     string
	group     string
	// 当前轮最后一条 assistant（最后出现者胜出）
	hasAssistant bool
	mid          string
	liveIndex    int
	ts           int64
	text         string
}

func (w *briefSessionWalk) flush(query string, out *[]SearchHit, limit int) {
	if !w.hasAssistant || len(*out) >= limit {
		w.hasAssistant = false
		return
	}
	if strings.Contains(strings.ToLower(w.text), query) {
		*out = append(*out, SearchHit{
			SessionID: w.sessionID, Title: w.title, Group: w.group, Role: "assistant",
			Mid: w.mid, LiveIndex: w.liveIndex, Ts: w.ts,
			Snippet: makeSearchSnippet(w.text, query, 60), Kind: "message",
		})
	}
	w.hasAssistant = false
}

// workspaceMatchSQL 工作区过滤片段（s 为 sessions 别名）：首个 ? 为空串时不过滤，
// 否则按 \→/、去尾斜杠、小写的口径比较 s.workspace（对齐前端 aiWorkspaceKey）。
// 叠斜杠与 . / .. 段不做 SQL 清理——工作区路径来自 openFolder，实践中规范。
const workspaceMatchSQL = `(? = '' OR lower(rtrim(replace(s.workspace, '\', '/'), '/')) = ?)`

// searchScopedSessionIndex 核心实现：
//   - brief=false（详细）：标题 + 全部 live 消息全文（FTS/LIKE，与侧栏会话搜索同源）；
//   - brief=true（简要）：标题 + 每条 user 消息 + 每轮最后一条 assistant 消息（作为该轮总结），
//     流式扫描带硬预算（总字节 / 墙钟 / 结果条数），超限置 Truncated。
//
// 两种模式都只搜未归档会话（archived_at = 0）与未压缩的 live 消息（live_index >= 0）。
// workspaceKey 非空时按工作区收窄（下推到 SQL，避免别的工作区命中占满 limit）；空串 = 不过滤。
func searchScopedSessionIndex(db *sql.DB, trigram bool, query string, limit int, brief bool, deadline time.Time, workspaceKey string) (ScopedSearchResult, error) {
	result := ScopedSearchResult{Hits: make([]SearchHit, 0, 16), Brief: brief}
	lowerQuery := strings.ToLower(query)
	// 归一化传入 key，与 SQL 对 s.workspace 的处理同口径（\→/、去尾斜杠、小写）。
	workspaceKey = strings.ToLower(strings.TrimRight(strings.ReplaceAll(strings.TrimSpace(workspaceKey), "\\", "/"), "/"))

	// 标题命中
	rows, err := db.Query(`SELECT s.id, s.title, s.group_name FROM sessions s WHERE s.archived_at=0 AND instr(lower(s.title), lower(?)) > 0 AND `+workspaceMatchSQL+` ORDER BY s.updated_at DESC LIMIT ?`, query, workspaceKey, workspaceKey, limit)
	if err != nil {
		return result, err
	}
	for rows.Next() {
		var id, title, groupName string
		if err := rows.Scan(&id, &title, &groupName); err != nil {
			rows.Close()
			return result, err
		}
		result.Hits = append(result.Hits, SearchHit{SessionID: id, Title: title, Group: groupName, LiveIndex: -1, Kind: "title"})
	}
	rows.Close()
	if len(result.Hits) >= limit || time.Now().After(deadline) {
		result.Truncated = len(result.Hits) >= limit
		return result, nil
	}

	if !brief {
		// 详细：复用既有全文检索链路，加未归档过滤
		useFTS := trigram && utf8.RuneCountInString(query) >= 3
		var rows *sql.Rows
		if useFTS {
			match := `"` + strings.ReplaceAll(query, `"`, `""`) + `"`
			rows, err = db.Query(`SELECT m.session_id, s.title, s.group_name, m.role, m.name, m.mid, m.live_index, m.ts,
				snippet(ai_messages_fts, 0, char(1), char(2), '…', 32)
				FROM ai_messages_fts
				JOIN messages m ON m.rowid = ai_messages_fts.rowid
				JOIN sessions s ON s.id = m.session_id
				WHERE ai_messages_fts MATCH ? AND m.live_index >= 0 AND s.archived_at = 0 AND `+workspaceMatchSQL+`
				ORDER BY bm25(ai_messages_fts) LIMIT ?`, match, workspaceKey, workspaceKey, limit-len(result.Hits))
		} else {
			rows, err = db.Query(`SELECT m.session_id, s.title, s.group_name, m.role, m.name, m.mid, m.live_index, m.ts, m.text
				FROM messages m JOIN sessions s ON s.id = m.session_id
				WHERE m.live_index >= 0 AND s.archived_at = 0 AND instr(lower(m.text), lower(?)) > 0 AND `+workspaceMatchSQL+`
				ORDER BY s.updated_at DESC, m.live_index DESC LIMIT ?`, query, workspaceKey, workspaceKey, limit-len(result.Hits))
		}
		if err != nil {
			return result, err
		}
		defer rows.Close()
		for rows.Next() {
			var hit SearchHit
			var ts int64
			var text string
			if err := rows.Scan(&hit.SessionID, &hit.Title, &hit.Group, &hit.Role, &hit.Name, &hit.Mid, &hit.LiveIndex, &ts, &text); err != nil {
				return result, err
			}
			hit.Ts = ts
			if !useFTS {
				text = makeSearchSnippet(text, query, 60)
			}
			hit.Snippet = text
			hit.Kind = "message"
			result.Hits = append(result.Hits, hit)
		}
		if err := rows.Err(); err != nil {
			return result, err
		}
		result.Truncated = false
		return result, nil
	}

	// 简要：流式扫描未归档会话的 live 消息（按会话 + live_index 顺序），
	// 只保留 user 消息与每轮最后一条 assistant。
	rows, err = db.Query(`SELECT m.session_id, s.title, s.group_name, m.role, m.mid, m.live_index, m.ts, m.text
		FROM messages m JOIN sessions s ON s.id = m.session_id
		WHERE m.live_index >= 0 AND s.archived_at = 0 AND `+workspaceMatchSQL+`
		ORDER BY m.session_id, m.live_index`, workspaceKey, workspaceKey)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	var walk briefSessionWalk
	scanned := int64(0)
	for rows.Next() {
		if len(result.Hits) >= limit || time.Now().After(deadline) || scanned > aiScopedSearchBriefScan {
			result.Truncated = true
			break
		}
		var sessionID, title, groupName, role, mid, text string
		var liveIndex, ts int64
		if err := rows.Scan(&sessionID, &title, &groupName, &role, &mid, &liveIndex, &ts, &text); err != nil {
			return result, err
		}
		scanned += int64(len(text))
		if walk.sessionID != sessionID {
			walk.flush(lowerQuery, &result.Hits, limit)
			walk = briefSessionWalk{sessionID: sessionID, title: title, group: groupName}
		}
		switch role {
		case "user":
			walk.flush(lowerQuery, &result.Hits, limit)
			if len(result.Hits) < limit && strings.Contains(strings.ToLower(text), lowerQuery) {
				result.Hits = append(result.Hits, SearchHit{
					SessionID: sessionID, Title: title, Group: groupName, Role: role,
					Mid: mid, LiveIndex: int(liveIndex), Ts: ts,
					Snippet: makeSearchSnippet(text, query, 60), Kind: "message",
				})
			}
		case "assistant":
			walk.hasAssistant = true
			walk.mid = mid
			walk.liveIndex = int(liveIndex)
			walk.ts = ts
			walk.text = text
		}
	}
	if err := rows.Err(); err != nil {
		return result, err
	}
	walk.flush(lowerQuery, &result.Hits, limit)
	result.Truncated = len(result.Hits) >= limit || scanned > aiScopedSearchBriefScan || time.Now().After(deadline)
	return result, nil
}

// Reset 关掉本进程句柄并删除索引文件（派生数据，随时可重建）。
func (x *Index) Reset() {
	x.mu.Lock()
	if x.db != nil {
		_ = x.db.Close()
		x.db = nil
	}
	x.dbPath = ""
	x.trigram = false
	path := x.Path()
	x.mu.Unlock()
	if path == "" {
		return
	}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		_ = os.Remove(path + suffix)
	}
}

// ---------- 查询入口（App 壳与测试共用） ----------

// Search 全量会话搜索（未归档 + 归档都参与）；首次调用会按需同步脏会话。
func (x *Index) Search(store Store, query string, limit int) ([]SearchHit, error) {
	q := strings.TrimSpace(query)
	if q == "" {
		return []SearchHit{}, nil
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	db, err := x.database()
	if err != nil {
		return nil, err
	}
	if err := syncSessionIndex(db, store); err != nil {
		return nil, err
	}
	return searchSessionIndex(db, x.trigram, q, limit)
}

// SearchScoped 全局搜索的 AI 会话通道：只搜未归档会话；brief=true 时只搜用户消息
// + 每轮最后一条 assistant（简要），false 为全文（详细）。
// workspaceKey 非空时按工作区收窄（归一化 key：\→/、去尾斜杠、小写），空串 = 搜全部。
// 硬预算：结果 ≤100 条、简要扫描 ≤32MB、脏索引重建 ≤1.5s、整次 ≤3s。
func (x *Index) SearchScoped(store Store, query string, limit int, brief bool, workspaceKey string) (ScopedSearchResult, error) {
	q := strings.TrimSpace(query)
	result := ScopedSearchResult{Hits: []SearchHit{}, Brief: brief}
	if q == "" {
		return result, nil
	}
	if limit <= 0 || limit > aiScopedSearchMaxLimit {
		limit = 30
	}
	db, err := x.database()
	if err != nil {
		return result, err
	}
	deadline := time.Now().Add(aiScopedSearchTimeBudget)
	if err := syncSessionIndexBudgeted(db, store, aiScopedSearchSyncBudget); err != nil {
		return result, err
	}
	return searchScopedSessionIndex(db, x.trigram, q, limit, brief, deadline, workspaceKey)
}

// Reindex 显式重建 = 删掉派生索引后从 JSONL 全量重来，也用来恢复损坏的索引。
func (x *Index) Reindex(store Store) (int, error) {
	x.Reset()
	db, err := x.database()
	if err != nil {
		return 0, err
	}
	if err := syncSessionIndex(db, store); err != nil {
		return 0, err
	}
	var count int
	if err := db.QueryRow(`SELECT count(*) FROM sessions WHERE dirty=0`).Scan(&count); err != nil {
		return 0, err
	}
	return count, nil
}

// Stats 返回索引健康度与容量统计。只读当前索引状态，不触发脏会话重建——
// 诊断面板调用它，若顺带重放全部脏会话，长会话会把「正在分析会话数据…」卡住不消失。
// 脏会话数照实上报（dirty 列），让诊断能看出有多少待索引，而不是先同步成 0。
func (x *Index) Stats(_ Store) (IndexStats, error) {
	stats := IndexStats{Exists: x.Exists()}
	if !stats.Exists {
		return stats, nil
	}
	db, err := x.database()
	if err != nil {
		return stats, err
	}
	stats.Exists = true
	stats.Trigram = x.trigram
	if err := db.QueryRow(`SELECT count(*) FROM sessions`).Scan(&stats.Sessions); err != nil {
		return stats, err
	}
	if err := db.QueryRow(`SELECT count(*) FROM messages`).Scan(&stats.Messages); err != nil {
		return stats, err
	}
	if err := db.QueryRow(`SELECT count(*) FROM sessions WHERE dirty=1`).Scan(&stats.Dirty); err != nil {
		return stats, err
	}
	if err := db.QueryRow(`SELECT COALESCE(max(indexed_at),0) FROM sessions`).Scan(&stats.IndexedAt); err != nil {
		return stats, err
	}
	if info, err := os.Stat(x.Path()); err == nil {
		stats.Bytes = info.Size()
	}
	return stats, nil
}
