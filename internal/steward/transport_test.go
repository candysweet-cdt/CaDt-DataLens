package steward

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"datalens/internal/aitransport"
)

func TestBoundTransportUnderstandsActualSSEAndNeverRedirects(t *testing.T) {
	var served, other atomic.Int32
	foreign := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) { other.Add(1); w.WriteHeader(200) }))
	defer foreign.Close()
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		n := served.Add(1)
		if req.URL.Path != "/v1/chat/completions" || req.Header.Get("Authorization") != "Bearer private-fake-key" {
			t.Error("wrong endpoint/member")
		}
		if n == 2 {
			http.Redirect(w, req, foreign.URL, http.StatusTemporaryRedirect)
			return
		}
		b, _ := io.ReadAll(req.Body)
		if !strings.Contains(string(b), `"model":"bound"`) {
			t.Error("wrong model")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: "+`{"choices":[{"index":0,"delta":{"content":"hello SSE"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`+"\n\ndata: [DONE]\n\n")
	}))
	defer gateway.Close()
	f := setup(t)
	f.d.Transport = aitransport.New(aitransport.Deps{})
	f.config = strings.Replace(accounts, "https://gateway.invalid", gateway.URL, 1)
	f.s = New(f.d)
	f.bind()
	r := f.start()
	y := f.ok(request{Op: "round", ID: r.TaskID})
	if served.Load() != 1 || y.Tasks[0].Answer != "hello SSE" || y.Tasks[0].Tokens != 3 {
		t.Fatal(y.Tasks[0])
	}
	r = f.start()
	if _, err := f.call("a", request{Op: "round", ID: r.TaskID}); err == nil {
		t.Fatal("redirect unexpectedly accepted")
	}
	if other.Load() != 0 || served.Load() != 2 {
		t.Fatal("sent to another endpoint or retried")
	}
}
func TestSharedQuotaReservations(t *testing.T) {
	f := setup(t)
	x := f.bind()
	n := f.s.copy()
	n.Tasks = append(n.Tasks, task{ID: "earlier", Status: "done", At: f.now.UnixMilli(), Rounds: dailyRounds - 1})
	if err := f.s.commit(n); err != nil {
		t.Fatal(err)
	}
	a := f.start()
	b, err := f.call("b", request{Op: "begin", Revision: a.Revision, ID: x.Binding.Key, Value: "request B"})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for owner, id := range map[string]string{"a": a.TaskID, "b": b.TaskID} {
		wg.Add(1)
		go func() { defer wg.Done(); _, _ = f.call(owner, request{Op: "round", ID: id}) }()
	}
	wg.Wait()
	if f.model.calls != 1 {
		t.Fatalf("expected one call, got %d", f.model.calls)
	}
}
