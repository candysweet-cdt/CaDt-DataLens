package lightedit

import (
	"sync"
	"testing"
	"time"
)

func TestOtherWindowVetoKeepsDraftAndDoesNotQuit(t *testing.T) {
	h, _, _, child, path, _ := managedFixture(t)
	if _, err := h.Command(child, "draft", 1, 1, "unsaved light text", ""); err != nil {
		t.Fatal(err)
	}
	session := &h.slots[child.name].session
	if content, _, ok, err := ReadDraft(session.Dir, session.Owner, path); err != nil || !ok || content != "unsaved light text" {
		t.Fatalf("draft not seeded: ok=%v content=%q err=%v", ok, content, err)
	}

	var mu sync.Mutex
	var events []string
	quits, closes, releases := 0, 0, 0
	veto := true
	h.Quit = func() {
		mu.Lock()
		defer mu.Unlock()
		quits++
	}
	h.Close = func(View) {
		mu.Lock()
		defer mu.Unlock()
		closes++
	}
	h.BeforeCommitClose = func(target View, all bool) (func(), bool) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, "before-commit")
		if veto {
			return nil, false
		}
		return func() {
			mu.Lock()
			defer mu.Unlock()
			releases++
		}, true
	}
	done := make(chan string, 4)
	h.Emit = func(v View, event, token string) {
		if event == "light-close-request" {
			if _, err := h.Command(v, "approve", 1, 1, token, ""); err != nil {
				done <- "approve-error: " + err.Error()
				return
			}
		}
		if event == "light-close-cancel" {
			done <- "cancelled"
		}
	}
	if !h.ReviewClose(nil, true) {
		t.Fatal("review did not start")
	}
	select {
	case event := <-done:
		if event != "cancelled" {
			t.Fatal(event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing cancel after veto")
	}
	waitClosed := func() {
		deadline := time.Now().Add(time.Second)
		for {
			h.Lock()
			closed := h.slots[child.name].request == "" && !h.closing
			h.Unlock()
			if closed {
				return
			}
			if time.Now().After(deadline) {
				t.Fatal("close review did not settle")
			}
			time.Sleep(time.Millisecond)
		}
	}
	waitClosed()
	mu.Lock()
	if quits != 0 || closes != 0 || releases != 0 {
		t.Fatalf("veto committed side effects: quits=%d closes=%d releases=%d", quits, closes, releases)
	}
	mu.Unlock()
	if child.ForceClosed() || !child.dirty.Load() {
		t.Fatal("veto cleared the dirty editor or force-closed it")
	}
	if content, _, ok, err := ReadDraft(session.Dir, session.Owner, path); err != nil || !ok || content != "unsaved light text" {
		t.Fatalf("veto removed or changed draft: ok=%v content=%q err=%v", ok, content, err)
	}

	mu.Lock()
	veto = false
	mu.Unlock()
	if !h.ReviewClose(nil, true) {
		t.Fatal("retry review did not start")
	}
	select {
	case event := <-done:
		if event == "cancelled" {
			t.Fatal("approved retry was cancelled")
		}
		t.Fatal(event)
	case <-time.After(150 * time.Millisecond):
	}
	deadline := time.Now().Add(time.Second)
	for {
		mu.Lock()
		settled := quits == 1 && releases == 1
		mu.Unlock()
		if settled {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("approved retry did not settle")
		}
		time.Sleep(time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if quits != 1 || closes != 0 || releases != 1 {
		t.Fatalf("approved retry did not commit exactly once: quits=%d closes=%d releases=%d", quits, closes, releases)
	}
	if !child.ForceClosed() || child.dirty.Load() {
		t.Fatal("approved retry did not mark force close / clean dirty")
	}
	if _, _, ok, err := ReadDraft(session.Dir, session.Owner, path); err != nil || ok {
		t.Fatalf("approved retry did not remove draft: ok=%v err=%v", ok, err)
	}
}
