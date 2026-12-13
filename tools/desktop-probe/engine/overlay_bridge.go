//go:build windows

package engine

// 宿主绘制时沿用 Worker 的 stdio 通道传递涟漪和截图暂停信号。
// 由输入扫描协程直接确认，不能排到等待截图的 tools/call 后面。
import (
	"encoding/json"
	"sync/atomic"
	"time"
)

var hostOverlay atomic.Pointer[overlayBridge]

type overlayBridge struct {
	write   func(any)
	seq     atomic.Uint64
	pending atomic.Pointer[overlayPause]
}

type overlayPause struct {
	seq  uint64
	done chan struct{}
}

func (b *overlayBridge) send(event string, x, y int32, seq uint64) {
	b.write(map[string]any{
		"jsonrpc": "2.0", "method": "notifications/cadt/desktopOverlay",
		"params": map[string]any{"event": event, "x": x, "y": y, "seq": seq},
	})
}

func (b *overlayBridge) acknowledge(raw json.RawMessage) {
	var seq uint64
	p := b.pending.Load()
	if p != nil && json.Unmarshal(raw, &seq) == nil && p.seq == seq && b.pending.CompareAndSwap(p, nil) {
		close(p.done)
	}
}

func (b *overlayBridge) suspend() func() {
	p := &overlayPause{seq: b.seq.Add(1), done: make(chan struct{})}
	b.pending.Store(p)
	b.send("suspend", 0, 0, p.seq)
	select {
	case <-p.done:
	case <-time.After(2 * time.Second):
		// 与本地反馈层保持同样的超时上限，连接异常时不阻塞 Worker。
		b.pending.CompareAndSwap(p, nil)
	}
	return func() { b.send("resume", 0, 0, p.seq) }
}
