package sessionstore

// History is a disposable, read-only projection of the event log. It does not
// replace replay, acquire a turn lease, or repair/write the original logs.
import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"datalens/internal/atomfile"
)

const (
	historyVersion    = 2
	historyFile       = "history.v1.index"
	historyMaxEvents  = 250_000
	historyMaxLine    = 16 << 20
	historyMaxIndex   = 64 << 20
	historyMaxPage    = 32
	historyMaxBody    = 64 << 10
	historyMaxPreview = 100
	historyMaxRail    = 400
)

var errorHistoryChanged = errors.New("会话历史有更新，请重新打开分页视图")
var errorHistoryLimit = errors.New("这个会话无法建立有界的历史索引；可选择完整载入")

type historyRow struct {
	Offset  int64  `json:"o"`
	Length  int    `json:"l"`
	Archive bool   `json:"a,omitempty"`
	Segment uint8  `json:"seg,omitempty"`
	Mid     string `json:"id,omitempty"`
	Role    string `json:"r,omitempty"`
	Preview string `json:"p,omitempty"`
	Label   string `json:"n,omitempty"`
	Hidden  bool   `json:"h,omitempty"`
	Turn    bool   `json:"t,omitempty"`
	Steer   bool   `json:"s,omitempty"`
	Images  int    `json:"i,omitempty"`
	Videos  int    `json:"vi,omitempty"`
}

type historyIndex struct {
	V          int          `json:"v"`
	Generation string       `json:"generation"`
	Seen       int          `json:"seen"`
	Rows       []historyRow `json:"rows"`
}

type historyMessage struct {
	Index   int    `json:"index"`
	Mid     string `json:"mid"`
	Role    string `json:"role"`
	Text    string `json:"text"`
	Label   string `json:"label,omitempty"`
	Images  int    `json:"images,omitempty"`
	Videos  int    `json:"videos,omitempty"`
	Omitted bool   `json:"omitted,omitempty"`
}

type historyTick struct {
	Index   int    `json:"index"`
	Mid     string `json:"mid"`
	Round   int    `json:"round"`
	Text    string `json:"text"`
	Summary string `json:"summary"`
	Steer   bool   `json:"steer"`
}

// HistoryPage does not contain metadata, audit records, prompts, reasoning,
// tool arguments or base64 attachments.
type HistoryPage struct {
	Generation string           `json:"generation"`
	Total      int              `json:"total"`
	Start      int              `json:"start"`
	Messages   []historyMessage `json:"messages"`
	Ticks      []historyTick    `json:"ticks,omitempty"`
}

type historyMessageJSON struct {
	Role       string            `json:"role"`
	Content    *string           `json:"content"`
	Kind       string            `json:"kind"`
	Silent     json.RawMessage   `json:"silent"`
	SystemNote json.RawMessage   `json:"systemNote"`
	Steer      bool              `json:"steer"`
	Images     []json.RawMessage `json:"images"`
	Videos     []json.RawMessage `json:"videos"`
	App        json.RawMessage   `json:"app"`
	Name       string            `json:"name"`
}

type historySource struct {
	file        *os.File
	info        os.FileInfo
	fingerprint string
	instance    string
	change      string
}

func (s historySource) close() {
	if s.file != nil {
		_ = s.file.Close()
	}
}

func openHistorySource(path string) (historySource, error) {
	f, err := openHistoryFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return historySource{}, nil
	}
	if err != nil {
		return historySource{}, err
	}
	closeOnFail := true
	defer func() {
		if closeOnFail {
			f.Close()
		}
	}()
	i, err := f.Stat()
	if err != nil {
		return historySource{}, err
	}
	if !i.Mode().IsRegular() {
		return historySource{}, errorHistoryChanged
	}
	id, change, err := historyIdentity(f, i)
	if err != nil {
		return historySource{}, err
	}
	// Guard timestamp granularity and detect torn-tail repair. Application writes
	// use append or atomic replacement, so replacement changes file identity.
	h := sha256.New()
	fmt.Fprintf(h, "%s:%s:%d:%d:", id, change, i.Size(), i.ModTime().UnixNano())
	const probe = int64(4096)
	span := min(probe, i.Size())
	if _, err := io.CopyN(h, io.NewSectionReader(f, 0, span), span); err != nil {
		return historySource{}, err
	}
	if _, err := io.CopyN(h, io.NewSectionReader(f, i.Size()-span, span), span); err != nil {
		return historySource{}, err
	}
	closeOnFail = false
	return historySource{file: f, info: i, fingerprint: hex.EncodeToString(h.Sum(nil)), instance: id, change: change}, nil
}

type historySources struct{ main, archive historySource }

func (s historySources) close() { s.main.close(); s.archive.close() }
func (s historySources) generation() string {
	return historyGeneration(s.main.fingerprint, s.archive.fingerprint)
}
func historyGeneration(main, archive string) string {
	h := sha256.Sum256([]byte(fmt.Sprintf("%d/%s/%s", historyVersion, main, archive)))
	return hex.EncodeToString(h[:])
}
func hasVacuumState(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, aiSessionVacuumState))
	return !errors.Is(err, os.ErrNotExist)
}
func openHistorySources(dir string) (historySources, error) {
	if hasVacuumState(dir) {
		return historySources{}, errorHistoryChanged
	}
	main, err := openHistorySource(filepath.Join(dir, aiSessionLogName))
	if err != nil {
		return historySources{}, err
	}
	archive, err := openHistorySource(filepath.Join(dir, aiSessionArchiveName))
	if err != nil {
		main.close()
		return historySources{}, err
	}
	return historySources{main, archive}, nil
}

// Keep one verified, immutable index per store. The log generation and
// the sidecar fingerprint must both match. Never hold the lock during I/O.
type historyPageCache struct {
	mu                sync.Mutex
	path, fingerprint string
	index             *historyIndex
}

func (c *historyPageCache) load(path, generation string) *historyIndex {
	source, err := openHistorySource(path)
	if err != nil || source.file == nil {
		c.mu.Lock()
		if c.path == path {
			c.index = nil
		}
		c.mu.Unlock()
		return nil
	}
	defer source.close()
	if source.info.Size() > 16<<20 {
		return decodeHistoryCache(source.file, generation)
	}
	c.mu.Lock()
	if c.index != nil && c.index.Generation == generation && path == c.path &&
		source.fingerprint == c.fingerprint {
		index := c.index
		c.mu.Unlock()
		return index
	}
	c.mu.Unlock()

	// Read from the fingerprinted handle, even during atomic replacement.
	index := decodeHistoryCache(source.file, generation)
	if index != nil {
		c.mu.Lock()
		c.path, c.fingerprint, c.index = path, source.fingerprint, index
		c.mu.Unlock()
	}
	return index
}

// Read a cache with an integrity check so corrupt data cannot choose arbitrary
// seek offsets. Also repeat range + event validation when a page is read.
func loadHistoryCache(path, generation string) *historyIndex {
	f, err := openHistoryFile(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	return decodeHistoryCache(f, generation)
}

func decodeHistoryCache(f *os.File, generation string) *historyIndex {
	stat, err := f.Stat()
	if err != nil || stat.Size() > historyMaxIndex || !stat.Mode().IsRegular() {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(f, historyMaxIndex+1))
	if err != nil || len(raw) > historyMaxIndex {
		return nil
	}
	payload := historyVerified(raw)
	var index historyIndex
	if json.Unmarshal(payload, &index) != nil || index.V != historyVersion || index.Generation != generation || len(index.Rows) > historyMaxEvents ||
		index.Seen < len(index.Rows) || index.Seen > historyMaxEvents {
		return nil
	}
	return &index
}
func clearHistoryCache(dir string) {
	for _, name := range []string{historyFile, historyAppendFile} {
		_ = os.Remove(filepath.Join(dir, name))
		_ = os.Remove(filepath.Join(dir, name+".partial"))
	}
}

func historyVerified(raw []byte) []byte {
	key, payload, ok := bytes.Cut(raw, []byte{'\n'})
	if !ok || len(key) != 64 {
		return nil
	}
	sum := sha256.Sum256(payload)
	if string(key) != hex.EncodeToString(sum[:]) {
		return nil
	}
	return payload
}

func historySigned(payload []byte) []byte {
	sum := sha256.Sum256(payload)
	return append(append([]byte(hex.EncodeToString(sum[:])), '\n'), payload...)
}
func saveHistoryCache(path string, index *historyIndex) bool {
	raw, err := json.Marshal(index)
	if err != nil || len(raw)+65 > historyMaxIndex {
		return false
	}
	return writeHistoryFile(path, historySigned(raw))
}

func writeHistoryFile(path string, raw []byte) bool {
	// No creation of parent dirs: a deleted session must never be resurrected.
	_ = os.Remove(path + ".partial")
	tmp, err := os.OpenFile(path+".partial", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return false
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(raw)
	if closeErr := tmp.Close(); err != nil || closeErr != nil {
		return false
	}
	return atomfile.Replace(tmp.Name(), path) == nil
}

func shortHistoryText(text string) string {
	var b strings.Builder
	count := 0
	space := false
	for _, r := range text {
		if unicode.IsSpace(r) || r == '\uFEFF' {
			space = count > 0
			continue
		}
		if space {
			if count == historyMaxPreview {
				return b.String() + "…"
			}
			b.WriteByte(' ')
			count++
			space = false
		}
		if count == historyMaxPreview {
			return b.String() + "…"
		}
		b.WriteRune(r)
		count++
	}
	return b.String()
}

func historyUserText(text string) string {
	// The injected environment prefix and quote wrapper are not user prompts.
	text = strings.TrimSpace(text)
	for _, pair := range [][2]string{{"<system-reminder>", "</system-reminder>"}, {"<quote>", "</quote>"}} {
		if strings.HasPrefix(text, pair[0]) {
			_, tail, found := strings.Cut(text, pair[1])
			if !found {
				return ""
			}
			text = strings.TrimSpace(tail)
		}
	}
	return text
}

func historyMessageRow(mid string, data json.RawMessage) (historyRow, bool) {
	var m historyMessageJSON
	if json.Unmarshal(data, &m) != nil {
		return historyRow{}, false
	}
	var app struct {
		Kind  string `json:"kind"`
		Label string `json:"label"`
	}
	_ = json.Unmarshal(m.App, &app)
	appPresent := jsTruthy(m.App)
	hidden := m.Kind == "model-switch" || jsTruthy(m.SystemNote) || jsTruthy(m.Silent)
	shortcut := app.Kind == "git" || app.Kind == "outline" || strings.HasPrefix(app.Label, "快捷操作 · ") || strings.HasPrefix(app.Label, "Git 快捷操作 · ")
	content := ""
	if m.Content != nil {
		content = *m.Content
	}
	if hidden && !shortcut {
		content = ""
	}
	if m.Role == "user" {
		content = historyUserText(content)
	}
	if appPresent && m.Role == "user" {
		content = app.Label
	}
	preview := shortHistoryText(content)
	if preview == "" && len(m.Images)+len(m.Videos) > 0 {
		preview = "（含附件）"
	}
	return historyRow{Mid: mid, Role: m.Role, Preview: preview, Label: shortHistoryText(app.Label), Hidden: hidden && !shortcut, Images: len(m.Images), Videos: len(m.Videos),
		Turn: m.Role == "user" && (!hidden || shortcut) && (!appPresent || shortcut) && preview != "", Steer: m.Steer}, true
}

func scanHistory(ctx context.Context, in historySource, fn func(int64, []byte) error) error {
	return scanHistoryFrom(ctx, in, 0, fn)
}

func scanHistoryFrom(ctx context.Context, in historySource, off int64, fn func(int64, []byte) error) error {
	if in.file == nil {
		return nil
	}
	reader := bufio.NewReaderSize(io.NewSectionReader(in.file, off, in.info.Size()-off), 64<<10)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		line, readErr := reader.ReadSlice('\n')
		if errors.Is(readErr, bufio.ErrBufferFull) {
			acc := append([]byte(nil), line...)
			for errors.Is(readErr, bufio.ErrBufferFull) {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				line, readErr = reader.ReadSlice('\n')
				if len(acc)+len(line) > historyMaxLine {
					return errorHistoryLimit
				}
				acc = append(acc, line...)
			}
			line = acc
		}
		if readErr == io.EOF {
			return nil
		} // uncommitted torn tail, same as replaySessionLog
		if readErr != nil {
			return readErr
		}
		if err := fn(off, line); err != nil {
			return err
		}
		off += int64(len(line))
	}
}

type historyEvent struct {
	Version  json.RawMessage `json:"v"`
	Type     string          `json:"t"`
	Mid      string          `json:"mid"`
	Archived json.RawMessage `json:"a"`
	Keep     json.RawMessage `json:"keep"`
	Message  json.RawMessage `json:"m"`
}
type historyEntry struct {
	row    historyRow
	dedupe string
}

func buildHistory(ctx context.Context, sources historySources, generation string) (*historyIndex, error) {
	var live, archived []historyEntry
	var side []historyRow
	reset := false
	seen := 0
	reader := func(isSide bool) func(int64, []byte) error {
		return func(offset int64, line []byte) error {
			seen++
			if seen > historyMaxEvents {
				return errorHistoryLimit
			}
			var e historyEvent
			if json.Unmarshal(line, &e) != nil {
				return nil
			}
			if jsNumberGT(e.Version, AI_SESSION_SCHEMA_V) {
				return nil
			}
			if isSide && e.Type != "msg" {
				return nil
			}
			switch e.Type {
			case "reset":
				reset = true
				live, archived = nil, nil
			case "archive":
				keep := keepClamped(jsKeep(e.Keep), len(live))
				archived = append(archived, live[:keep]...)
				live = live[keep:]
			case "truncate":
				keep := keepClamped(jsKeep(e.Keep), len(live))
				clear(live[keep:])
				live = live[:keep]
			case "msg":
				if !jsObjectLike(e.Message) {
					return nil
				}
				row, ok := historyMessageRow(e.Mid, e.Message)
				if !ok {
					return nil
				}
				row.Offset, row.Length, row.Archive = offset, len(line), isSide
				if isSide {
					side = append(side, row)
				} else if jsTruthy(e.Archived) {
					archived = append(archived, historyEntry{row: row})
				} else {
					live = append(live, historyEntry{row: row, dedupe: dedupeKeyOf(e.Message)})
				}
			}
			return nil
		}
	}
	if err := scanHistory(ctx, sources.main, reader(false)); err != nil {
		return nil, err
	}
	if !reset {
		if err := scanHistory(ctx, sources.archive, reader(true)); err != nil {
			return nil, err
		}
	}
	last := make(map[string]int)
	for i, e := range live {
		if e.dedupe != "" {
			last[e.dedupe] = i
		}
	}
	rows := make([]historyRow, 0, len(side)+len(archived)+len(live))
	rows = append(rows, side...)
	for _, e := range archived {
		e.row.Segment = 1
		rows = append(rows, e.row)
	}
	for i, e := range live {
		if e.dedupe == "" || last[e.dedupe] == i {
			e.row.Segment = 2
			rows = append(rows, e.row)
		}
	}
	return &historyIndex{V: historyVersion, Generation: generation, Seen: seen, Rows: rows}, nil
}

func (index *historyIndex) ticks() []historyTick {
	total := 0
	for _, row := range index.Rows {
		if row.Turn {
			total++
		}
	}
	n := min(total, historyMaxRail)
	if n == 0 {
		return nil
	}
	out := make([]historyTick, 0, n)
	cursor, round := 0, 0
	var segment uint8
	var current *historyTick
	for i, row := range index.Rows {
		if segment != row.Segment || row.Role == "user" && !row.Hidden {
			current = nil
		}
		segment = row.Segment
		if row.Turn {
			if !row.Steer {
				round++
			}
			// Evenly spaced across the whole timeline, with first/last retained.
			// Actual round numbers and generation-relative indices are unchanged.
			if len(out) < n && (n == 1 || cursor == len(out)*(total-1)/(n-1)) {
				out = append(out, historyTick{Index: i, Mid: row.Mid, Round: max(1, round), Text: row.Preview, Steer: row.Steer})
				current = &out[len(out)-1]
			}
			cursor++
		} else if current != nil && row.Role == "assistant" && !row.Hidden && row.Preview != "" {
			current.Summary = row.Preview
			current = nil
		}
	}
	return out
}

func truncateHistoryBody(text string) string {
	if len(text) <= historyMaxBody {
		return text
	}
	n := historyMaxBody
	for n > 0 && !utf8.RuneStart(text[n]) {
		n--
	}
	return text[:n]
}

func historyReadRow(source historySource, row historyRow, ordinal int) (historyMessage, error) {
	msg := historyMessage{Index: ordinal, Mid: row.Mid, Role: row.Role, Label: row.Label, Images: row.Images, Videos: row.Videos}
	if source.file == nil || row.Offset < 0 || row.Length <= 0 || int64(row.Length) > source.info.Size()-row.Offset || row.Length > historyMaxLine {
		return msg, errorHistoryChanged
	}
	// No base64/blob copy over the bridge. A single massive JSONL event is
	// displayed as a preview; the original remains available in full mode.
	if row.Length > historyMaxBody*2 {
		if !row.Hidden {
			msg.Text = row.Preview
		}
		msg.Omitted = true
		return msg, nil
	}
	raw := make([]byte, row.Length)
	if _, err := source.file.ReadAt(raw, row.Offset); err != nil {
		return msg, err
	}
	var e historyEvent
	var m historyMessageJSON
	if raw[len(raw)-1] != '\n' || json.Unmarshal(raw, &e) != nil || e.Type != "msg" || e.Mid != row.Mid ||
		json.Unmarshal(e.Message, &m) != nil || m.Role != row.Role {
		return msg, errorHistoryChanged
	}
	if m.Content != nil {
		text := *m.Content
		if m.Role == "user" {
			text = historyUserText(text)
		}
		if jsTruthy(m.App) && m.Role == "user" {
			text = row.Label
		}
		if jsTruthy(m.SystemNote) || jsTruthy(m.Silent) {
			text = ""
		}
		msg.Text = truncateHistoryBody(text)
		msg.Omitted = len(msg.Text) < len(text)
	}
	return msg, nil
}

func (s *Store) readHistory(ctx context.Context, id, expected string, offset, limit int) (HistoryPage, error) {
	var out HistoryPage
	path, err := s.BodyPath(id)
	if err != nil {
		return out, err
	}
	dir := filepath.Dir(path)
	if s.gone(id) {
		return out, ErrSessionGone
	}
	source, err := openHistorySources(dir)
	if err != nil {
		return out, err
	}
	defer source.close()
	generation := source.generation()
	if expected != "" && generation != expected {
		return out, errorHistoryChanged
	}
	cache := filepath.Join(dir, historyFile)
	index := s.historyPageCache.load(cache, generation)
	warm := index != nil
	if !warm {
		index, err = extendHistory(ctx, dir, source)
		if err != nil {
			return out, err
		}
		if index == nil {
			index, err = buildHistory(ctx, source, generation)
			if err != nil {
				return out, err
			}
		}
	}
	limit = min(historyMaxPage, max(1, limit))
	if offset < 0 {
		offset = max(0, len(index.Rows)-limit)
	}
	out = HistoryPage{Generation: generation, Total: len(index.Rows), Start: min(offset, len(index.Rows)), Messages: make([]historyMessage, 0, limit)}
	if expected == "" {
		out.Ticks = index.ticks()
	}
	for i := out.Start; i < out.Total && len(out.Messages) < limit; i++ {
		if err := ctx.Err(); err != nil {
			return HistoryPage{}, err
		}
		row := index.Rows[i]
		f := source.main
		if row.Archive {
			f = source.archive
		}
		msg, err := historyReadRow(f, row, i)
		if err != nil {
			return HistoryPage{}, err
		}
		out.Messages = append(out.Messages, msg)
	}
	fresh, err := openHistorySources(dir)
	if err != nil {
		return HistoryPage{}, err
	}
	defer fresh.close()
	if generation != fresh.generation() || s.gone(id) {
		return HistoryPage{}, errorHistoryChanged
	}
	if err := ctx.Err(); err != nil {
		return HistoryPage{}, err
	}
	if !warm && source.main.file != nil {
		// Verify and publish under the existing writer protocol so an edit/delete
		// cannot be followed by persisting stale previews. Never hold it during scan.
		_ = s.withSessionLock(id, "", false, func(lockedDir string) error {
			if lockedDir != dir || ctx.Err() != nil {
				return nil
			}
			verified, err := openHistorySources(lockedDir)
			if err != nil {
				return nil
			}
			defer verified.close()
			if verified.generation() == generation && saveHistoryCache(cache, index) {
				bindHistoryProof(dir, verified.main)
			}
			return nil
		})
	}
	return out, nil
}

// AISessionHistory serves one bounded display page. No write or execution state
// is produced here. Context cancellation reaches each streaming rebuild.
func (s *Service) AISessionHistory(ctx context.Context, id, generation string, offset, limit int) (HistoryPage, error) {
	store, err := s.store()
	if err != nil {
		return HistoryPage{}, err
	}
	// One rebuild/seek at a time per store. Canceled requests do not hold a
	// session write lock or launch background work that outlives a view.
	select {
	case s.historyGate <- struct{}{}:
		defer func() { <-s.historyGate }()
	case <-ctx.Done():
		return HistoryPage{}, ctx.Err()
	}
	return store.readHistory(ctx, id, generation, offset, limit)
}
