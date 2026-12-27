package sessionstore

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func historyFixture(id, role, content string) string {
	event := map[string]any{"v": 1, "t": "msg", "mid": id, "m": map[string]any{"role": role, "content": content}}
	b, _ := json.Marshal(event)
	return string(b) + "\n"
}

func TestPagedHistoryReplayAndCache(t *testing.T) {
	s := New(t.TempDir())
	ctx := context.Background()
	id := "session-history"
	log := "{\"t\":\"header\",\"v\":1}\n" +
		historyFixture("one", "user", "<system-reminder>hidden</system-reminder>甲") +
		historyFixture("aa", "assistant", "第一轮") +
		"{\"t\":\"archive\",\"keep\":2}\n" +
		historyFixture("edit", "user", "错误") +
		"{\"t\":\"truncate\",\"keep\":0}\n" +
		historyFixture("edit", "user", "正确") +
		"{\"t\":\"msg\",\"mid\":\"d1\",\"m\":{\"role\":\"user\",\"content\":\"旧注入\",\"dedupeKey\":\"a\"}}\n" +
		"{\"t\":\"msg\",\"mid\":\"d2\",\"m\":{\"role\":\"user\",\"content\":\"新注入\",\"dedupeKey\":\"a\"}}\n" +
		"{\"t\":\"msg\",\"v\":40,\"mid\":\"skip\",\"m\":{\"role\":\"user\",\"content\":\"future\"}}\n" +
		historyFixture("old", "assistant", "结尾")
	if err := s.Append(id, log); err != nil {
		t.Fatal(err)
	}
	dir, err := s.sessionDir(id)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, aiSessionLogName)
	side := filepath.Join(dir, aiSessionArchiveName)
	if err = os.WriteFile(side, []byte(historyFixture("s1", "user", "旧归档")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(log+`{"t":"msg","mid":"torn","m":{"role":"user","content":"忽略"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	page, err := s.readHistory(ctx, id, "", -1, 3)
	if err != nil {
		t.Fatal(err)
	}
	if page.Total != 6 || page.Start != 3 || len(page.Messages) != 3 || page.Messages[0].Text != "正确" || page.Messages[1].Mid != "d2" {
		t.Fatalf("unexpected recent: %#v", page)
	}
	older, err := s.readHistory(ctx, id, page.Generation, 0, 3)
	if err != nil {
		t.Fatal(err)
	}
	if len(older.Ticks) > 0 || older.Messages[0].Mid != "s1" || older.Messages[1].Text != "甲" || older.Messages[2].Mid != "aa" {
		t.Fatalf("unexpected older: %#v", older)
	}
	if len(page.Ticks) != 4 || page.Ticks[1].Summary != "第一轮" || page.Ticks[0].Text != "旧归档" {
		t.Fatalf("unexpected ticks: %#v", page.Ticks)
	}
	raw, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(raw), "\"mid\":\"torn\"") {
		t.Fatal("read changed primary log")
	}
	cache := filepath.Join(dir, historyFile)
	blob, err := os.ReadFile(cache)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cache, append(blob, 0), 0o600); err != nil {
		t.Fatal(err)
	}
	rebuilt, err := s.readHistory(ctx, id, page.Generation, 0, 1)
	if err != nil || rebuilt.Messages[0].Mid != "s1" {
		t.Fatalf("rebuild after cache corruption %#v %v", rebuilt, err)
	}
	good, err := os.ReadFile(cache)
	if err != nil || string(good) != string(blob) {
		t.Fatalf("cache not restored: %v", err)
	}
	if err := s.Append(id, historyFixture("new", "user", "追加")); err != nil {
		t.Fatal(err)
	}
	// This fixture had a torn tail when the index was built, so no receipt
	// existed; normal append repairs it and the index must rebuild.
	if _, err := os.Stat(cache); !os.IsNotExist(err) {
		t.Fatalf("torn-tail cache did not invalidate: %v", err)
	}
	if _, err := s.readHistory(ctx, id, page.Generation, 0, 1); err != errorHistoryChanged {
		t.Fatalf("stale after append: %v", err)
	}
	latest, err := s.readHistory(ctx, id, "", -1, 1)
	if err != nil || latest.Total != 7 || latest.Messages[0].Mid != "new" {
		t.Fatalf("stale/incomplete append: %#v %v", latest, err)
	}
	if err := s.Rewrite(id, "{\"t\":\"reset\"}\n"+historyFixture("fresh", "user", "重写")); err != nil {
		t.Fatal(err)
	}
	reset, err := s.readHistory(ctx, id, "", 0, 32)
	if err != nil || reset.Total != 1 || reset.Messages[0].Mid != "fresh" {
		t.Fatalf("reset leaked old archive: %#v %v", reset, err)
	}
}

func TestPagedHistoryCoincidentStatAndCancel(t *testing.T) {
	s := New(t.TempDir())
	id := "session-generation"
	ctx := context.Background()
	old, new := historyFixture("one", "user", "111"), historyFixture("one", "user", "222")
	if err := s.Append(id, old); err != nil {
		t.Fatal(err)
	}
	a, err := s.readHistory(ctx, id, "", -1, 24)
	if err != nil {
		t.Fatal(err)
	}
	path, err := s.BodyPath(id)
	if err != nil {
		t.Fatal(err)
	}
	stamp, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Rewrite(id, new); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, time.Now(), stamp.ModTime()); err != nil {
		t.Fatal(err)
	}
	if _, err := s.readHistory(ctx, id, a.Generation, 0, 8); err != errorHistoryChanged {
		t.Fatalf("stale after same-length rewrite: %v", err)
	}
	b, err := s.readHistory(ctx, id, "", -1, 24)
	if err != nil || b.Messages[0].Text != "222" {
		t.Fatalf("rewrite: %#v %v", b, err)
	}
	canceled, stop := context.WithCancel(ctx)
	stop()
	if _, err := s.readHistory(canceled, id, "", -1, 24); err != context.Canceled {
		t.Fatalf("did not honor cancellation: %v", err)
	}
	if _, err := s.readHistory(ctx, "../escape", "", -1, 24); err == nil {
		t.Fatal("accepted traversal")
	}
}

func assertHistoryAppendResult(t *testing.T, v *historyIndex, err error, count int) {
	t.Helper()
	if err != nil || v == nil || len(v.Rows) != count {
		t.Fatalf("incremental result %v rows wanted %d (error %v)", v != nil, count, err)
	}
}
func TestPagedHistoryControlledAppendAndStaleGeneration(t *testing.T) {
	ctx := context.Background()
	s := New(t.TempDir())
	id := "session-increment"
	if err := s.Append(id, historyFixture("a", "user", "一")+historyFixture("b", "assistant", "二")); err != nil {
		t.Fatal(err)
	}
	base, err := s.readHistory(ctx, id, "", -1, 24)
	if err != nil {
		t.Fatal(err)
	}
	path, err := s.BodyPath(id)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(path)
	seed := openHistoryProof(dir)
	if seed == nil {
		t.Skip("this filesystem has no supported change time")
	}
	original, err := os.ReadFile(filepath.Join(dir, historyFile))
	if err != nil {
		t.Fatal(err)
	}

	// Two windows/stores may append after one index build. Both must extend
	// the same base receipt and not touch previous cached message offsets.
	newer := New(s.Root)
	for step, store := range []*Store{s, newer} {
		line := historyFixture(fmt.Sprint(step), "user", strings.Repeat("新", 3000))
		if err := store.Append(id, line); err != nil {
			t.Fatal(err)
		}
	}
	unchanged, err := os.ReadFile(filepath.Join(dir, historyFile))
	if err != nil || string(unchanged) != string(original) {
		t.Fatal("writer rewrote or invalidated index on ordinary append")
	}
	after := openHistoryProof(dir)
	if after == nil || seed.Base != after.Base || seed.Start != after.Start || after.End-after.Start <= 0 {
		t.Fatalf("receipt broken: %+v", after)
	}

	sources, err := openHistorySources(dir)
	if err != nil {
		t.Fatal(err)
	}
	incremental, err := extendHistory(ctx, dir, sources)
	sources.close()
	assertHistoryAppendResult(t, incremental, err, 4)
	if row := incremental.Rows[1]; row.Offset != int64(len(historyFixture("a", "user", "一"))) || row.Mid != "b" {
		t.Fatalf("previous offsets changed: %#v", row)
	}
	if _, err = s.readHistory(ctx, id, base.Generation, 0, 1); err != errorHistoryChanged {
		t.Fatalf("old browser generation: %v", err)
	}
	page, err := s.readHistory(ctx, id, "", -1, 2)
	if err != nil || page.Total != 4 || page.Messages[1].Mid != "1" {
		t.Fatalf("wrong page: %+v %v", page, err)
	}
	expected := openHistoryProof(dir)
	if expected == nil || expected.Base != expected.To || expected.Start != after.End {
		t.Fatalf("new index did not roll checkpoint forward: %+v", expected)
	}

	if err := s.Append(id, `{"t":"truncate","keep":1}`+"\n"+historyFixture("replace", "assistant", "编辑")); err != nil {
		t.Fatal(err)
	}
	if openHistoryProof(dir) != nil {
		t.Fatal("truncate continued proof")
	}
	final, err := s.readHistory(ctx, id, "", 0, 24)
	if err != nil || final.Total != 2 || final.Messages[1].Mid != "replace" {
		t.Fatalf("truncate failed: %#v %v", final, err)
	}
}

func TestPagedHistoryExternalMiddleEditAndCrashFallback(t *testing.T) {
	ctx := context.Background()
	s := New(t.TempDir())
	id := "session-external"
	edge := strings.Repeat("x", 9000)
	if err := s.Append(id, historyFixture("head", "user", edge)+historyFixture("secret", "assistant", "old-middle")+historyFixture("end", "user", edge)); err != nil {
		t.Fatal(err)
	}
	_, err := s.readHistory(ctx, id, "", -1, 24)
	if err != nil {
		t.Fatal(err)
	}
	path, err := s.BodyPath(id)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(path)
	if openHistoryProof(dir) == nil {
		t.Skip("this filesystem has no supported change time")
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	start := strings.Index(string(original), "old-middle")
	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("new-middle"), int64(start)); err != nil {
		f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, time.Now(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := s.Append(id, historyFixture("later", "user", "added")); err != nil {
		t.Fatal(err)
	}
	if openHistoryProof(dir) != nil {
		t.Fatal("outside in-place edit accepted despite restored mtime")
	}
	full, err := s.readHistory(ctx, id, "", 0, 24)
	if err != nil || full.Total != 4 || full.Messages[1].Text != "new-middle" {
		t.Fatalf("full fallback wrong: %#v %v", full, err)
	}
	f, err = os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	// An unknown writer appended a committed row and died during the next one.
	if _, err := f.WriteString(historyFixture("external", "user", "outside") + `{"t":"msg","mid":"torn"`); err != nil {
		f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	sources, err := openHistorySources(dir)
	if err != nil {
		t.Fatal(err)
	}
	cache, err := extendHistory(ctx, dir, sources)
	sources.close()
	if err != nil || cache != nil {
		t.Fatal("unproven external growth/torn suffix was accepted")
	}
	full, err = s.readHistory(ctx, id, "", 0, 24)
	if err != nil || full.Total != 5 || full.Messages[4].Mid != "external" {
		t.Fatalf("replay torn fallback wrong: %#v %v", full, err)
	}
	if err := s.Append(id, historyFixture("after-crash", "user", "verified after repair")); err != nil {
		t.Fatal(err)
	}
	if openHistoryProof(dir) != nil {
		t.Fatal("repair created a false append witness")
	}
	full, err = s.readHistory(ctx, id, "", 0, 24)
	if err != nil || full.Total != 6 || full.Messages[5].Mid != "after-crash" {
		t.Fatalf("recovery page wrong: %#v %v", full, err)
	}
}

func TestPagedHistorySizeHintAndOversizeMessage(t *testing.T) {
	s := New(t.TempDir())
	s.readLimitOverride = 2 << 20
	id := "session-few"
	ctx := context.Background()
	content := strings.Repeat("超", 480000)
	if err := s.Append(id, "{\"t\":\"header\",\"v\":1}\n"+historyFixture("a", "user", content)+historyFixture("b", "assistant", content)); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteMeta(id, `{"id":"session-few","messageCount":2}`); err != nil {
		t.Fatal(err)
	}
	page, err := s.readHistory(ctx, id, "", -1, 24)
	if err != nil || page.Total != 2 || !page.Messages[0].Omitted || len(page.Messages[0].Text) > 400 {
		t.Fatalf("unbounded page: %v", err)
	}
	listed, err := NewService(Deps{Store: s}).AISessionList()
	if err != nil || len(listed) != 1 {
		t.Fatalf("list: %v", err)
	}
	var meta struct {
		Bytes int64 `json:"_historyBytes"`
	}
	if err := json.Unmarshal([]byte(listed[0]), &meta); err != nil || meta.Bytes <= s.bodyReadLimit() {
		t.Fatalf("missing history size hint: %+v %v", meta, err)
	}
	if raw, err := s.List(); err != nil || strings.Contains(raw[0], "_historyBytes") {
		t.Fatalf("disk meta changed: %v", err)
	}
	if _, err := s.Read(id); err == nil || !strings.Contains(err.Error(), "session-too-large:") {
		t.Fatalf("fixture bypassed full policy: %v", err)
	}
	if err := NewService(Deps{Store: s}).AISessionDelete(id); err != nil {
		t.Fatal(err)
	}
	if _, err := s.readHistory(ctx, id, "", -1, 24); err == nil {
		t.Fatal("read deleted cache")
	}
}

func TestPagedHistoryLargeBounds(t *testing.T) {
	s := New(t.TempDir())
	id := "session-large"
	const msgCount = 7500
	if testing.Short() {
		t.Skip("large synthetic paging fixture")
	}
	var b strings.Builder
	payload := strings.Repeat("字段1234", 1300)
	for i := 0; i < msgCount; i++ {
		b.WriteString(historyFixture(fmt.Sprint(i), "user", payload))
	}
	b.WriteString(historyFixture("wide", "assistant", strings.Repeat("大", 100_000)))
	length := b.Len()
	if err := s.Append(id, b.String()); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	cold, err := s.readHistory(context.Background(), id, "", -1, 24)
	if err != nil {
		t.Fatal(err)
	}
	diskScan := time.Since(start)
	start = time.Now()
	warm, err := s.readHistory(context.Background(), id, "", -1, 24)
	if err != nil {
		t.Fatal(err)
	}
	elapsed := time.Since(start)
	filePath, err := s.BodyPath(id)
	if err != nil {
		t.Fatal(err)
	}
	cache, err := os.Stat(filepath.Join(filepath.Dir(filePath), historyFile))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(warm)
	if err != nil {
		t.Fatal(err)
	}
	if cold.Total != msgCount+1 || warm.Total != cold.Total || len(warm.Messages) != 24 || !warm.Messages[23].Omitted || len(warm.Ticks) != 400 || warm.Ticks[0].Mid != "0" || warm.Ticks[399].Mid != fmt.Sprint(msgCount-1) || warm.Ticks[399].Round != msgCount {
		t.Fatalf("page count or bound failed")
	}
	// Warm transfer seeks only the record ranges of the requested page, plus
	// two 4-KiB integrity probes per source (+ final verification probes).
	sources, err := openHistorySources(filepath.Dir(filePath))
	if err != nil {
		t.Fatal(err)
	}
	defer sources.close()
	cached := loadHistoryCache(filepath.Join(filepath.Dir(filePath), historyFile), warm.Generation)
	logReadBound := 2 * 2 * 4096
	for _, row := range cached.Rows[warm.Start:] {
		if row.Length <= historyMaxBody*2 {
			logReadBound += row.Length
		}
	}
	if logReadBound > 2<<20 {
		t.Fatalf("page read unexpectedly large: %d", logReadBound)
	}
	if len(raw) >= length/20 {
		t.Fatalf("bridge payload is not bounded: %d of %d", len(raw), length)
	}
	t.Logf("disk log %d B, metadata file %d B, warm log read upper bound %d B (not OS I/O counter), warm bridge reply %d B, cold %v, warm %v", length, cache.Size(), logReadBound, len(raw), diskScan, elapsed)
	dir := filepath.Dir(filePath)
	if openHistoryProof(dir) == nil {
		t.Skip("this filesystem has no supported change time")
	}
	appendPayload := historyFixture("inc", "user", strings.Repeat("新的", 1000))
	if err := s.Append(id, appendPayload); err != nil {
		t.Fatal(err)
	}
	proof := openHistoryProof(dir)
	if proof == nil || proof.End-proof.Start != int64(len(appendPayload)) {
		t.Fatalf("unexpected incremental log range: %+v", proof)
	}
	afterSource, err := openHistorySources(dir)
	if err != nil {
		t.Fatal(err)
	}
	incremental, err := extendHistory(context.Background(), dir, afterSource)
	afterSource.close()
	assertHistoryAppendResult(t, incremental, err, msgCount+2)
	start = time.Now()
	final, err := s.readHistory(context.Background(), id, "", -1, 24)
	postAppendElapsed := time.Since(start)
	if err != nil || final.Total != msgCount+2 || final.Messages[23].Mid != "inc" {
		t.Fatalf("post-append page failed: %#v %v", final, err)
	}
	t.Logf("warm after append: %d B actual committed tail replay (plus probes/requested page), %v full open", proof.End-proof.Start, postAppendElapsed)
}

func TestHistoryResidentIndex(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, historyFile)
	if !saveHistoryCache(path, &historyIndex{V: historyVersion, Generation: "g"}) {
		t.Fatal("save")
	}
	var c historyPageCache
	first := c.load(path, "g")
	if first == nil || first != c.load(path, "g") || c.load(path, "changed") != nil {
		t.Fatal("generation or reuse")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if c.load(path, "g") != nil {
		t.Fatal("stale index")
	}
	if err := os.Mkdir(filepath.Join(dir, ImagesDir), 0700); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(withHistoryHint([]byte("{}"), dir)), "_hasMedia") {
		t.Fatal("missing media hint")
	}
}

func TestHistoryResidentIndexSameStatDamage(t *testing.T) {
	path := filepath.Join(t.TempDir(), historyFile)
	if !saveHistoryCache(path, &historyIndex{V: historyVersion, Generation: "g"}) {
		t.Fatal("save")
	}
	var cache historyPageCache
	if cache.load(path, "g") == nil {
		t.Fatal("cold load")
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, make([]byte, st.Size()), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(path, st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}
	if cache.load(path, "g") != nil {
		t.Fatal("reused corrupt index after same-size rewrite with restored mtime")
	}
}
