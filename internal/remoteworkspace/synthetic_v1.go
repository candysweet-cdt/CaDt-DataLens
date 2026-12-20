package remoteworkspace

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	syntheticSessionRef  = "s_demo_story"
	syntheticQuietRef    = "s_demo_quiet"
	syntheticSessionPath = "/v1/sessions/" + syntheticSessionRef
	syntheticQuietPath   = "/v1/sessions/" + syntheticQuietRef
)

// SyntheticV1Options cannot configure a production endpoint. An enabled
// instance is still only an http.Handler; it never owns a listening socket.
type SyntheticV1Options struct {
	Enabled   bool
	Authority string
}

// SyntheticV1 serves compiled-in, read-only examples. There is deliberately
// no App/session-store port or way to supply real project data.
type SyntheticV1 struct {
	mu        sync.Mutex
	authority string
	bearer    string
	closed    bool
	changes   chan struct{}
	stopped   chan struct{}
	streams   chan struct{}
	story     v1Snapshot
	quiet     v1Snapshot
	replay    []v1Event
}

func NewSyntheticV1(opts SyntheticV1Options) (*SyntheticV1, string, error) {
	service := &SyntheticV1{closed: !opts.Enabled, stopped: make(chan struct{}), streams: make(chan struct{}, 2), changes: make(chan struct{})}
	if !opts.Enabled {
		close(service.stopped)
		return service, "", nil
	}
	address, err := netip.ParseAddrPort(opts.Authority)
	if err != nil || !address.Addr().IsLoopback() || address.Addr().Zone() != "" || address.Port() == 0 || address.String() != opts.Authority {
		return nil, "", errors.New("synthetic v1 requires a canonical literal loopback address and port")
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, "", err
	}
	token := base64.RawURLEncoding.EncodeToString(secret)
	service.authority = opts.Authority
	service.bearer = "Bearer " + token
	service.story = v1Snapshot{Ref: syntheticSessionRef, Epoch: "e_demo_story", Revision: 1, Seq: 1,
		Messages: []v1Message{
			{ID: "m_demo_question", Role: "user", Text: "这是一条合成问题。"},
			{ID: "m_demo_reply", Role: "assistant", Text: "演示第一段🙂"},
		},
		ActiveTurn: &v1Turn{ID: "t_demo_story", MessageID: "m_demo_reply", State: "running"},
	}
	service.quiet = v1Snapshot{Ref: syntheticQuietRef, Epoch: "e_demo_quiet", Revision: 1, Seq: 0,
		Messages: []v1Message{{ID: "m_demo_quiet", Role: "assistant", Text: "另一个合成会话。"}}}
	return service, token, nil
}

func (s *SyntheticV1) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped != nil && !s.closed {
		s.bearer = ""
		s.closed = true
		close(s.stopped)
	}
}

func (s *SyntheticV1) serveAllowed(r *http.Request) (int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped == nil || s.closed {
		return http.StatusNotFound, "not_found"
	}
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return http.StatusForbidden, "origin_rejected"
	}
	ip, err := netip.ParseAddr(peer)
	origins := r.Header.Values("Origin")
	if r.TLS == nil || err != nil || !ip.IsLoopback() || ip.Zone() != "" || r.Host != s.authority ||
		len(origins) > 1 || (len(origins) == 1 && origins[0] != "https://"+s.authority) {
		return http.StatusForbidden, "origin_rejected"
	}
	for _, header := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Port"} {
		if len(r.Header.Values(header)) > 0 {
			return http.StatusForbidden, "origin_rejected"
		}
	}
	if r.Method != http.MethodGet {
		return http.StatusMethodNotAllowed, "read_only"
	}
	credentials := r.Header.Values("Authorization")
	if len(credentials) != 1 || subtle.ConstantTimeCompare([]byte(credentials[0]), []byte(s.bearer)) != 1 {
		return http.StatusUnauthorized, "authentication_required"
	}
	if r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
		return http.StatusBadRequest, "invalid_request"
	}
	return 0, ""
}

func (s *SyntheticV1) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if status, code := s.serveAllowed(r); status != 0 {
		switch status {
		case http.StatusUnauthorized:
			w.Header().Set("WWW-Authenticate", "Bearer")
		case http.StatusMethodNotAllowed:
			w.Header().Set("Allow", "GET")
		}
		respondV1(w, status, v1Error{code})
		return
	}
	if r.URL.RawPath != "" || r.URL.Opaque != "" || r.URL.Fragment != "" {
		respondV1(w, http.StatusNotFound, v1Error{"not_found"})
		return
	}
	switch r.URL.Path {
	case syntheticSessionPath + "/events", syntheticQuietPath + "/events":
		epoch, after, valid := parseV1Cursor(r.URL.RawQuery)
		if !valid {
			respondV1(w, http.StatusBadRequest, v1Error{"invalid_cursor"})
			return
		}
		s.serveStream(w, r, r.URL.Path == syntheticSessionPath+"/events", epoch, after)
	case "/v1/catalog", syntheticSessionPath, syntheticQuietPath:
		if r.URL.RawQuery != "" || r.URL.ForceQuery {
			respondV1(w, http.StatusBadRequest, v1Error{"invalid_request"})
			return
		}
		if r.URL.Path == "/v1/catalog" {
			respondV1(w, http.StatusOK, makeSyntheticV1Catalog())
			return
		}
		s.mu.Lock()
		snapshot := s.snapshotLocked(r.URL.Path == syntheticSessionPath)
		s.mu.Unlock()
		respondV1(w, http.StatusOK, snapshot)
	default:
		respondV1(w, http.StatusNotFound, v1Error{"not_found"})
	}
}

func makeSyntheticV1Catalog() v1Catalog {
	return v1Catalog{ProtocolVersion: 1, HostID: "h_demo", DisplayName: "DataLens 合成主机",
		Workspaces: []v1Workspace{{Ref: "w_demo", DisplayName: "合成工作区", Sessions: []v1Session{
			{Ref: syntheticSessionRef, Title: "在途演示", Capabilities: []string{"session.read"}},
			{Ref: syntheticQuietRef, Title: "只读第二会话", Capabilities: []string{"session.read"}},
		}}}}
}

func (s *SyntheticV1) snapshotLocked(story bool) v1Snapshot {
	snapshot := s.quiet
	if story {
		snapshot = s.story
	}
	snapshot.Messages = append([]v1Message(nil), snapshot.Messages...)
	return snapshot
}

func parseV1Cursor(raw string) (string, uint64, bool) {
	if len(raw) > 256 {
		return "", 0, false
	}
	q, err := url.ParseQuery(raw)
	if err != nil || len(q) != 2 || len(q["epoch"]) != 1 || len(q["after"]) != 1 {
		return "", 0, false
	}
	epoch := q["epoch"][0]
	if epoch == "" || len(epoch) > 64 || strings.ContainsFunc(epoch, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-')
	}) {
		return "", 0, false
	}
	after := q["after"][0]
	seq, err := strconv.ParseUint(after, 10, 53)
	return epoch, seq, err == nil && seq <= maxInteroperableSeq && strconv.FormatUint(seq, 10) == after
}

func respondV1(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (s *SyntheticV1) streamWindow(story bool, epoch string, after uint64) ([]v1Event, <-chan struct{}, bool, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current := s.quiet
	if story {
		current = s.story
	}
	oldest := uint64(0)
	if story {
		oldest = 1 // The fixture's initial snapshot is the earliest replayable cursor.
	}
	if s.closed || epoch != current.Epoch || after < oldest || after > current.Seq {
		return nil, nil, false, false
	}
	backlog := make([]v1Event, 0, 2)
	if story {
		for _, item := range s.replay {
			if item.Seq > after {
				backlog = append(backlog, item)
			}
		}
	}
	return backlog, s.changes, story && current.ActiveTurn == nil, true
}

func (s *SyntheticV1) serveStream(w http.ResponseWriter, r *http.Request, story bool, epoch string, after uint64) {
	select {
	case s.streams <- struct{}{}:
		defer func() { <-s.streams }()
	default:
		respondV1(w, http.StatusTooManyRequests, v1Error{"busy"})
		return
	}
	backlog, changed, done, valid := s.streamWindow(story, epoch, after)
	if !valid {
		respondV1(w, http.StatusGone, v1Error{"snapshot_required"})
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	out := http.NewResponseController(w)
	encoder := json.NewEncoder(w)
	send := func(frame any) bool {
		select {
		case <-r.Context().Done():
			return false
		case <-s.stopped:
			return false
		default:
		}
		if err := out.SetWriteDeadline(time.Now().Add(2 * time.Second)); err != nil {
			return false
		}
		return encoder.Encode(frame) == nil && out.Flush() == nil
	}
	beat := v1Heartbeat{"heartbeat", epoch}
	if !send(beat) {
		return
	}
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	lifetime := time.NewTimer(30 * time.Second)
	defer lifetime.Stop()
	for {
		for _, item := range backlog {
			if !send(item) {
				return
			}
			after = item.Seq
		}
		if done {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-s.stopped:
			return
		case <-lifetime.C:
			return
		case <-heartbeat.C:
			if !send(beat) {
				return
			}
		case <-changed:
		}
		backlog, changed, done, valid = s.streamWindow(story, epoch, after)
		if !valid {
			return
		}
	}
}

// advance is driven only by the synthetic integration test, never HTTP. It
// cannot accept content, file paths, session IDs or product state.
func (s *SyntheticV1) advance() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.story.ActiveTurn == nil {
		return false
	}
	var event v1Event
	switch s.story.Seq {
	case 1:
		text := "，演示续接。"
		event = v1Event{Epoch: s.story.Epoch, Seq: 2, Revision: 1, Type: "answer.delta", TurnID: s.story.ActiveTurn.ID, MessageID: s.story.ActiveTurn.MessageID, Text: text}
		s.story.Messages[1].Text += text
	case 2:
		event = v1Event{Epoch: s.story.Epoch, Seq: 3, Revision: 2, Type: "turn.finished", TurnID: s.story.ActiveTurn.ID, Result: "completed"}
		s.story.ActiveTurn = nil
	default:
		return false
	}
	s.story.Seq, s.story.Revision = event.Seq, event.Revision
	s.replay = append(s.replay, event)
	close(s.changes)
	s.changes = make(chan struct{})
	return true
}
