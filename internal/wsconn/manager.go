// Package wsconn 管理按业务隔离的 WebSocket 独占租约。连接和租约的生命周期分离：
// 一次请求结束只释放使用权，连接内的业务状态随物理连接销毁，不跨代迁移。
package wsconn

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"
)

type SocketPool struct {
	mu     sync.Mutex
	slots  map[string]*slot
	limit  int
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

type slot struct {
	key       string
	conn      *socket
	busy      bool
	wake      chan struct{}
	idleSince time.Time
	timer     *time.Timer
	state     any // 仅持有租约的适配器能读写；池不解释业务数据。
}

func NewSocketPool(limit int) *SocketPool {
	if limit < 1 {
		panic("WebSocket 连接上限必须为正数")
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &SocketPool{slots: make(map[string]*slot), limit: limit, ctx: ctx, cancel: cancel}
}

// reserve 在拨号前占位，避免同键并发建立两个会话。不同键只可淘汰闲置连接。
func (p *SocketPool) reserve(ctx context.Context, key string) (*slot, error) {
	for {
		p.mu.Lock()
		if p.ctx.Err() != nil || ctx.Err() != nil {
			p.mu.Unlock()
			return nil, context.Canceled
		}
		if s := p.slots[key]; s != nil {
			if s.busy {
				wake := s.wake
				p.mu.Unlock()
				select {
				case <-wake:
					continue
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-p.ctx.Done():
					return nil, context.Canceled
				}
			}
			s.timer.Stop()
			s.timer = nil
			s.busy = true
			s.wake = make(chan struct{})
			p.mu.Unlock()
			return s, nil
		}
		var victim *slot
		if len(p.slots) >= p.limit {
			for _, s := range p.slots {
				if !s.busy && (victim == nil || s.idleSince.Before(victim.idleSince)) {
					victim = s
				}
			}
			if victim == nil {
				p.mu.Unlock()
				return nil, errors.New("WebSocket 连接池已满")
			}
			p.removeLocked(victim)
		}
		s := &slot{key: key, busy: true, wake: make(chan struct{})}
		p.slots[key] = s
		p.wg.Add(1)
		p.mu.Unlock()
		if victim != nil {
			victim.conn.stop()
		}
		return s, nil
	}
}

// HasSocket 仅用于判断是否值得申请复用，不能替代 Acquire 后对实际租约状态的校验。
func (p *SocketPool) HasSocket(key string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.slots[key] != nil
}

// Acquire 只握手、不发送业务消息。失败时返回握手响应，供调用者区分限流和协议不支持。
func (p *SocketPool) Acquire(req *http.Request, transport http.RoundTripper, key string, idle time.Duration, maxFrame int64) (*SocketLease, *http.Response, error) {
	if key == "" || idle <= 0 || maxFrame <= 0 {
		return nil, nil, errors.New("无效的 WebSocket 连接参数")
	}
	s, err := p.reserve(req.Context(), key)
	if err != nil {
		return nil, nil, err
	}
	l := &SocketLease{pool: p, s: s, idle: idle, epoch: s.wake}
	if s.conn != nil {
		l.reused = true
		return l, nil, nil
	}
	defer p.wg.Done()
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	detach := context.AfterFunc(p.ctx, cancel)
	defer detach()
	c, resp, err := dial(ctx, req, transport, maxFrame)
	p.mu.Lock()
	if err != nil || ctx.Err() != nil || p.ctx.Err() != nil {
		p.removeLocked(s)
		p.mu.Unlock()
		if c != nil {
			c.stop()
		}
		if err == nil {
			err = context.Canceled
		}
		return nil, resp, err
	}
	s.conn = c
	p.wg.Add(1)
	p.mu.Unlock()
	go func() { defer p.wg.Done(); c.readLoop(); p.discard(s) }()
	return l, nil, nil
}

func (p *SocketPool) removeLocked(s *slot) {
	if p.slots[s.key] != s {
		return
	}
	delete(p.slots, s.key)
	if s.timer != nil {
		s.timer.Stop()
	}
	if s.busy {
		close(s.wake)
	}
}

func (p *SocketPool) discard(s *slot) {
	p.mu.Lock()
	p.removeLocked(s)
	p.mu.Unlock()
	s.conn.stop()
}

func (p *SocketPool) expire(s *slot, epoch chan struct{}) {
	p.mu.Lock()
	if p.slots[s.key] != s || s.busy || s.wake != epoch {
		p.mu.Unlock()
		return
	}
	p.removeLocked(s)
	p.mu.Unlock()
	s.conn.stop()
}

// Close 幂等，取消未完成的握手并等待读循环退出，不无限阻塞宿主退出。
func (p *SocketPool) Close() {
	p.mu.Lock()
	p.cancel()
	var conns []*socket
	for _, s := range p.slots {
		p.removeLocked(s)
		if s.conn != nil {
			conns = append(conns, s.conn)
		}
	}
	p.mu.Unlock()
	for _, c := range conns {
		c.stop()
	}
	done := make(chan struct{})
	go func() { p.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
	}
}
