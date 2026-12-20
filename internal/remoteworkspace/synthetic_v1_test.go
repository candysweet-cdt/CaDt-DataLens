package remoteworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

type v1Vectors struct {
	Catalog          json.RawMessage
	InitialSnapshot  json.RawMessage
	QuietSnapshot    json.RawMessage
	EventStream      []json.RawMessage
	FinishedSnapshot json.RawMessage
	Errors           []struct {
		HTTPStatus int
		Body       json.RawMessage
	}
}

func readVectors(t *testing.T) v1Vectors {
	t.Helper()
	f, err := os.Open("testdata/v1_readonly_vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var vector v1Vectors
	dec := json.NewDecoder(f)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&vector); err != nil {
		t.Fatal(err)
	}
	return vector
}

func matchV1(t *testing.T, reader io.Reader, want json.RawMessage) {
	t.Helper()
	got := json.RawMessage{}
	if err := json.NewDecoder(reader).Decode(&got); err != nil {
		t.Fatal(err)
	}
	matchV1JSON(t, got, want)
}

func matchV1JSON(t *testing.T, got, want json.RawMessage) {
	t.Helper()
	var a, b any
	if err := json.Unmarshal(got, &a); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(want, &b); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(a, b) {
		t.Fatalf("fixture wire differs: got %s; want %s", got, want)
	}
}

func newSyntheticTLS(t *testing.T) (*SyntheticV1, *httptest.Server, string) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	service, token, err := NewSyntheticV1(SyntheticV1Options{Enabled: true, Authority: listener.Addr().String()})
	if err != nil {
		t.Fatal(err)
	}
	host := &httptest.Server{Listener: listener, Config: &http.Server{
		Handler: service, ReadHeaderTimeout: time.Second, MaxHeaderBytes: 8 * 1024,
	}}
	host.StartTLS()
	t.Cleanup(host.Close)
	t.Cleanup(service.Close)
	host.Client().Timeout = 3 * time.Second
	return service, host, "Bearer " + token
}

func TestSyntheticV1DefaultClosed(t *testing.T) {
	s, token, err := NewSyntheticV1(SyntheticV1Options{})
	if err != nil || token != "" {
		t.Fatalf("default configuration should be closed without token: %v", err)
	}
	defer s.Close()
	for _, authority := range []string{"0.0.0.0:12345", "10.0.0.1:12345", "localhost:12345", "127.0.0.1:0", "[::]:12345", "127.0.0.1"} {
		if _, token, err := NewSyntheticV1(SyntheticV1Options{Enabled: true, Authority: authority}); err == nil || token != "" {
			t.Fatal("fixture accepted a non-explicit or non-loopback authority")
		}
	}
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "https://127.0.0.1:12345/v1/catalog", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatal("default disabled handler served a route")
	}
}

func TestSyntheticV1ReadOnlyTLSWireVectors(t *testing.T) {
	v := readVectors(t)
	service, host, auth := newSyntheticTLS(t)
	client := host.Client()
	for _, item := range []struct {
		path string
		want json.RawMessage
	}{
		{"/v1/catalog", v.Catalog},
		{syntheticSessionPath, v.InitialSnapshot},
		{syntheticQuietPath, v.QuietSnapshot},
	} {
		res := requestSyntheticV1(t, t.Context(), client, host.URL+item.path, http.MethodGet, auth, "", "", 200)
		matchV1(t, res.Body, item.want)
		_ = res.Body.Close()
	}
	const cursor = "/events?epoch=e_demo_story&after="
	ctx, cancel := context.WithCancel(t.Context())
	stream := requestSyntheticV1(t, ctx, client, host.URL+syntheticSessionPath+cursor+"1", http.MethodGet, auth, "", "", 200)
	if compact := stream.Header.Get("Content-Type"); !strings.HasPrefix(compact, "application/x-ndjson") {
		t.Fatalf("unexpected stream media type: %q", compact)
	}
	streamDec := json.NewDecoder(stream.Body)
	decode := func(dec *json.Decoder, want json.RawMessage) {
		t.Helper()
		var got json.RawMessage
		if err := dec.Decode(&got); err != nil {
			t.Fatal(err)
		}
		matchV1JSON(t, got, want)
	}
	decode(streamDec, v.EventStream[0])
	if !service.advance() {
		t.Fatal("cannot advance synthetic story")
	}
	decode(streamDec, v.EventStream[1])
	cancel()
	_ = stream.Body.Close()
	if !service.advance() || service.advance() {
		t.Fatal("did not reach exactly one authoritative finish")
	}
	replay := requestSyntheticV1(t, t.Context(), client, host.URL+syntheticSessionPath+cursor+"2", http.MethodGet, auth, "", "", 200)
	defer replay.Body.Close()
	replayDec := json.NewDecoder(replay.Body)
	decode(replayDec, v.EventStream[0]) // heartbeat has no seq and does not advance cursor.
	decode(replayDec, v.EventStream[2])
	var extra json.RawMessage
	if err := replayDec.Decode(&extra); !errors.Is(err, io.EOF) {
		t.Fatalf("unexpected frame or close error: %v", err)
	}
	finished := requestSyntheticV1(t, t.Context(), client, host.URL+syntheticSessionPath, http.MethodGet, auth, "", "", 200)
	defer finished.Body.Close()
	matchV1(t, finished.Body, v.FinishedSnapshot)
}

func TestSyntheticV1FailClosed(t *testing.T) {
	v := readVectors(t)
	service, host, auth := newSyntheticTLS(t)
	client := host.Client()
	for _, row := range []struct {
		name, path, method, bearer, origin, host string
		code                                     int
	}{
		{"missing authority", "/v1/catalog", http.MethodGet, "", "", "", 401},
		{"missing ref", "/v1/sessions/unknown", http.MethodGet, auth, "", "", 404},
		{"other origin", "/v1/catalog", http.MethodGet, auth, "https://other.invalid", "", 403},
		{"other host", "/v1/catalog", http.MethodGet, auth, "", "other.invalid", 403},
		{"no write", syntheticSessionPath + "/messages", http.MethodPost, auth, "", "", 405},
		{"no settings", "/v1/settings", http.MethodGet, auth, "", "", 404},
		{"no alternate encoding", "/v1/sessions/s%5fdemo_story", http.MethodGet, auth, "", "", 404},
		{"same epoch future cursor", syntheticSessionPath + "/events?epoch=e_demo_story&after=2", http.MethodGet, auth, "", "", 410},
		{"same epoch expired cursor", syntheticSessionPath + "/events?epoch=e_demo_story&after=0", http.MethodGet, auth, "", "", 410},
		{"wrong epoch", syntheticSessionPath + "/events?epoch=e_other&after=1", http.MethodGet, auth, "", "", 410},
		{"oversized cursor", syntheticSessionPath + "/events?epoch=e_demo_story&after=9007199254740992", http.MethodGet, auth, "", "", 400},
		{"duplicate cursor", syntheticSessionPath + "/events?epoch=e_demo_story&after=1&after=1", http.MethodGet, auth, "", "", 400},
		{"query token rejected", syntheticSessionPath + "/events?epoch=e_demo_story&after=1&token=synth", http.MethodGet, auth, "", "", 400},
	} {
		t.Run(row.name, func(t *testing.T) {
			res := requestSyntheticV1(t, t.Context(), client, host.URL+row.path, row.method, row.bearer, row.origin, row.host, row.code)
			defer res.Body.Close()
			for _, entry := range v.Errors {
				if entry.HTTPStatus == res.StatusCode {
					matchV1(t, res.Body, entry.Body)
					return
				}
			}
			t.Fatal("error missing from interoperability vectors")
		})
	}
	opened := []*http.Response{
		requestSyntheticV1(t, t.Context(), client, host.URL+syntheticQuietPath+"/events?epoch=e_demo_quiet&after=0", http.MethodGet, auth, "", "", 200),
		requestSyntheticV1(t, t.Context(), client, host.URL+syntheticQuietPath+"/events?epoch=e_demo_quiet&after=0", http.MethodGet, auth, "", "", 200),
	}
	for _, res := range opened {
		defer res.Body.Close()
	}
	extra := requestSyntheticV1(t, t.Context(), client, host.URL+syntheticQuietPath+"/events?epoch=e_demo_quiet&after=0", http.MethodGet, auth, "", "", 429)
	defer extra.Body.Close()
	matchV1(t, extra.Body, json.RawMessage(`{"code":"busy"}`))
	service.Close()
	for _, res := range opened {
		var frame json.RawMessage
		dec := json.NewDecoder(res.Body)
		if err := dec.Decode(&frame); err != nil {
			t.Fatal(err)
		}
		if err := dec.Decode(&frame); !errors.Is(err, io.EOF) {
			t.Fatalf("fixture Close did not end the stream: %v", err)
		}
	}
	closed := requestSyntheticV1(t, t.Context(), client, host.URL+"/v1/catalog", http.MethodGet, auth, "", "", 404)
	defer closed.Body.Close()
}

func TestSyntheticV1RejectsPlainForeignPeerAndForeignToken(t *testing.T) {
	service, host, auth := newSyntheticTLS(t)
	peer, foreign, err := NewSyntheticV1(SyntheticV1Options{Enabled: true, Authority: host.Listener.Addr().String()})
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	for _, tc := range []struct {
		name, scheme, source, token, header, value string
		code                                       int
	}{
		{"plain", "http", "127.0.0.1:1234", auth, "", "", 403},
		{"foreign network peer", "https", "10.0.0.1:1234", auth, "", "", 403},
		{"forwarded authority", "https", "127.0.0.1:1234", auth, "X-Forwarded-Host", host.Listener.Addr().String(), 403},
		{"other instance token", "https", "127.0.0.1:1234", "Bearer " + foreign, "", "", 401},
		{"exact authority", "https", "127.0.0.1:1234", auth, "Origin", host.URL, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, tc.scheme+"://"+host.Listener.Addr().String()+"/v1/catalog", nil)
			r.RemoteAddr = tc.source
			r.Header.Set("Authorization", tc.token)
			if tc.header != "" {
				r.Header.Set(tc.header, tc.value)
			}
			w := httptest.NewRecorder()
			service.ServeHTTP(w, r)
			if w.Code != tc.code {
				t.Fatalf("HTTP %d, want %d", w.Code, tc.code)
			}
		})
	}
}

func requestSyntheticV1(t *testing.T, ctx context.Context, client *http.Client, url, method, bearer, origin, host string, want int) *http.Response {
	t.Helper()
	r, err := http.NewRequestWithContext(ctx, method, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	if host != "" {
		r.Host = host
	}
	if bearer != "" {
		r.Header.Set("Authorization", bearer)
	}
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	res, err := client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = res.Body.Close() })
	if res.StatusCode != want {
		t.Fatalf("%s returned %d, want %d", method, res.StatusCode, want)
	}
	return res
}
