// lease.go：一个租约服务一轮顺序的文本消息交换。Release 后不能再读写或二次归还。
// 取消一次 Read 不取消物理连接，适配器仍可在自己的短期限内发出中断帧。
package wsconn

import (
	"context"
	"io"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type SocketLease struct {
	pool     *SocketPool
	s        *slot
	epoch    chan struct{}
	idle     time.Duration
	reused   bool
	mu       sync.RWMutex
	released bool
}

func (l *SocketLease) Reused() bool { return l.reused }
func (l *SocketLease) State() any {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if l.released {
		return nil
	}
	return l.s.state
}
func (l *SocketLease) Read(ctx context.Context) ([]byte, error) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if l.released {
		return nil, io.ErrClosedPipe
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case data, ok := <-l.s.conn.frames:
		if !ok {
			if err := l.s.conn.readErr; err != nil {
				return nil, err
			}
			return nil, io.EOF
		}
		return data, nil
	}
}
func (l *SocketLease) Write(ctx context.Context, data []byte) error {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if l.released {
		return io.ErrClosedPipe
	}
	return socketFailure(l.s.conn.raw.Write(ctx, websocket.MessageText, data))
}
func (l *SocketLease) Release(keep bool, state any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.released {
		return
	}
	l.released = true
	p, s := l.pool, l.s
	p.mu.Lock()
	if p.slots[s.key] != s || s.wake != l.epoch {
		p.mu.Unlock()
		return
	}
	if !keep || s.conn.ctx.Err() != nil || len(s.conn.frames) > 0 {
		p.removeLocked(s)
		p.mu.Unlock()
		s.conn.stop()
		return
	}
	s.state = state
	s.busy = false
	s.idleSince = time.Now()
	close(s.wake)
	s.timer = time.AfterFunc(l.idle, func() { p.expire(s, l.epoch) })
	p.mu.Unlock()
}
