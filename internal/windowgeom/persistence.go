package windowgeom

import (
	"sync"
	"time"
)

const saveDelay = 500 * time.Millisecond

// Persistence 在首次读写时加载；同一实例的所有写入都经过单一串行出口。
// mu 只保护排队状态，不覆盖 I/O；writeMu 保护从取快照到原子替换的完整顺序。
type Persistence struct {
	store   func() *Store
	save    func(*Store) error
	onError func(error)
	delay   time.Duration

	mu       sync.Mutex
	timer    *time.Timer
	revision uint64
	dirty    bool
	writeMu  sync.Mutex
}

// NewPersistence 由宿主提供路径和异步失败报告；空路径仍使用内存存储。
func NewPersistence(path func() string, onError func(error)) *Persistence {
	if path == nil || onError == nil {
		panic("windowgeom: missing persistence dependency")
	}
	return &Persistence{store: sync.OnceValue(func() *Store { return Load(path()) }), save: (*Store).Save, onError: onError, delay: saveDelay}
}

func (p *Persistence) Get(key string) (Rect, bool) { return p.store().Get(key) }

func (p *Persistence) Put(key string, r Rect) {
	store := p.store()
	p.mu.Lock()
	defer p.mu.Unlock()
	if !store.Put(key, r) {
		return
	}
	p.dirty = true
	p.revision++
	rev := p.revision
	if p.timer != nil {
		p.timer.Stop()
	}
	p.timer = time.AfterFunc(p.delay, func() {
		if err := p.commit(rev, false); err != nil {
			p.onError(err)
		}
	})
}

// Flush 等待已在写盘的回调完成，再提交其间新增的变更。只要写入失败就保持
// dirty，下一次 Flush 仍可重试；无变更时不加载文件，也不重复写盘。
func (p *Persistence) Flush() error { return p.commit(0, true) }

func (p *Persistence) commit(rev uint64, flush bool) error {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	p.mu.Lock()
	if flush {
		if p.timer != nil {
			p.timer.Stop()
		}
		// Stop 不等于回调已结束：同时废弃已经排队、但尚未取得写锁的旧回调。
		p.revision++
	} else if rev != p.revision {
		p.mu.Unlock()
		return nil
	}
	p.timer = nil
	if !p.dirty {
		p.mu.Unlock()
		return nil
	}
	rev = p.revision
	p.mu.Unlock()
	err := p.save(p.store())
	p.mu.Lock()
	if err == nil && rev == p.revision {
		p.dirty = false
	}
	p.mu.Unlock()
	return err
}
