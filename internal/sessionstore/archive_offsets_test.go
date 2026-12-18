package sessionstore

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestArchiveOffsetsGenerationAndCursor(t *testing.T) {
	store := New(t.TempDir())
	id := "session-archive-cursor"
	dir := filepath.Join(store.Root, id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, aiSessionArchiveName)
	var content strings.Builder
	const records = 5301
	for i := 0; i < records; i++ {
		if i%7 == 0 {
			content.WriteString("\r\n  \t\n")
		}
		if i%6 == 0 {
			content.WriteString("not-json\n") // still a consumed event row
		} else {
			fmt.Fprintf(&content, "{\"v\":1,\"t\":\"msg\",\"mid\":\"%05d\",\"a\":1,\"m\":{\"role\":\"user\",\"content\":\"keep\"}}\n", i)
		}
	}
	content.WriteString("{torn") // not a complete event
	if err := os.WriteFile(path, []byte(content.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	head, err := store.ReadArchive(id, 0, 0)
	if err != nil || head.Total != records || head.Complete || len(head.Events) != 0 || head.NextOffset != 0 {
		t.Fatalf("head %+v, err=%v", head, err)
	}
	index := store.archiveOffsets.find(path, head.Generation)
	if index == nil || len(index.checkpoints) > archiveIndexPoints || len(index.checkpoints) < 2 {
		t.Fatalf("bad/missing offset index: %+v", index)
	}
	for offset := 0; offset < records; {
		page, err := store.ReadArchive(id, offset, 100)
		if err != nil || page.Generation != head.Generation || page.NextOffset != min(records, offset+100) ||
			page.Complete != (page.NextOffset == records) || len(page.Events) != page.NextOffset-offset {
			t.Fatalf("invalid cursor at %d, next %d, err=%v", offset, page.NextOffset, err)
		}
		for j, event := range page.Events {
			ordinal := offset + j
			if ordinal%6 == 0 && event != "not-json" || ordinal%6 != 0 && !strings.Contains(event, fmt.Sprintf("%05d", ordinal)) {
				t.Fatalf("row %d shifted: %s", ordinal, event)
			}
		}
		offset = page.NextOffset
	}
	if store.archiveOffsets.find(path, head.Generation) != index {
		t.Fatal("heat must reuse the exact cached offset index")
	}
	before := []byte(content.String())
	needle := []byte("\"mid\":\"02501\",")
	if !bytes.Contains(before, needle) {
		t.Fatal("fixture does not have middle event")
	}
	changed := bytes.Replace(before, needle, []byte("\"mid\":\"xxxxx\","), 1)
	oldStat, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, changed, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, oldStat.ModTime(), oldStat.ModTime()); err != nil {
		t.Fatal(err)
	}
	newPage, err := store.ReadArchive(id, 2501, 1)
	if err != nil || newPage.Generation == head.Generation || len(newPage.Events) != 1 || !strings.Contains(newPage.Events[0], "xxxxx") {
		t.Fatalf("same-length middle rewrite got stale revision: %+v, %v", newPage, err)
	}
}

func TestArchiveOffsetsBytePageKeepsWholeLargeEvent(t *testing.T) {
	store := New(t.TempDir())
	id := "session-byte-page"
	dir := filepath.Join(store.Root, id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(filepath.Join(dir, aiSessionArchiveName))
	if err != nil {
		t.Fatal(err)
	}
	for _, size := range []int{archivePageBytes/2 + 1, archivePageBytes/2 + 1, archivePageBytes + 1, 5} {
		if _, err := fmt.Fprintln(f, strings.Repeat("x", size)); err != nil {
			f.Close()
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	for offset, size := range []int{archivePageBytes/2 + 1, archivePageBytes/2 + 1, archivePageBytes + 1, 5} {
		page, err := store.ReadArchive(id, offset, 100)
		if err != nil || len(page.Events) != 1 || len(page.Events[0]) != size ||
			page.NextOffset != offset+1 || page.Complete != (offset == 3) {
			t.Fatalf("invalid large page %d (%d rows, next %d): %v", offset, len(page.Events), page.NextOffset, err)
		}
	}
}
