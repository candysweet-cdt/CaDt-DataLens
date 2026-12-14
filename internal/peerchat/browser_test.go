package peerchat

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"testing"
)

// 仅由离线浏览器测试通过 stdin/stdout 驱动，不监听端口，不打开用户数据。
// 与 Wails 共用真实 Go 入口和 SQLite 事务。测试用的 50 轮样本缩短流式延迟。
func TestPeerPreviewBridge(t *testing.T) {
	if os.Getenv("CADT_TEST_PEER_STDIO") != "1" {
		t.Skip("browser fixture")
	}
	root := t.TempDir()
	var mu sync.Mutex
	emit := func(v any) { mu.Lock(); defer mu.Unlock(); _ = json.NewEncoder(os.Stdout).Encode(v) }
	preview := os.Getenv("CADT_TEST_PEER_PREVIEW") == "1"
	h := New(Deps{Root: func() string { return root }, Notify: func(id string) { emit(map[string]any{"changed": id}) },
		Provider: fake(func(ctx context.Context, p Prompt, d func(string) error) error {
			if !preview && p.Text == "合成接话样例" {
				return d("@松墨 这是文本，不是任务")
			}
			return (Demo{}).Stream(ctx, p, d)
		})})
	defer Close(h)
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		var call struct {
			ID     int
			Method string
			Args   []json.RawMessage
		}
		if err := json.Unmarshal(in.Bytes(), &call); err != nil {
			t.Fatal(err)
		}
		var result any
		var err error
		get := func(index int, dst any) {
			if index >= len(call.Args) {
				t.Fatal("missing argument")
			}
			if e := json.Unmarshal(call.Args[index], dst); e != nil {
				t.Fatal(e)
			}
		}
		var id string
		switch call.Method {
		case "PeerRooms":
			result, err = h.PeerRooms()
		case "PeerRoomCreate":
			var names []string
			get(0, &id)
			get(1, &names)
			result, err = h.PeerRoomCreate(id, names)
		case "PeerSend":
			var s Send
			get(0, &s)
			result, err = h.PeerSend(s)
		case "PeerSnapshot":
			var n int64
			get(0, &id)
			get(1, &n)
			result, err = h.PeerSnapshot(id, n)
		case "PeerStop":
			var m string
			get(0, &id)
			get(1, &m)
			err = h.PeerStop(id, m)
		default:
			err = errors.New("unsupported action")
		}
		msg := ""
		if err != nil {
			msg = err.Error()
		}
		emit(map[string]any{"id": call.ID, "error": msg, "result": result})
	}
	if err := in.Err(); err != nil {
		t.Fatal(err)
	}
}
