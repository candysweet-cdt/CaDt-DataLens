// engine.go：编排引擎公共状态、构造、启停与通知出口。所有状态变更都在同一把锁内完成；
// 事件、通知、快照与验收执行只在锁外调用。supervisor 判定只用自己的时间戳，
// 不向前端询问“还在跑吗”；前端只主动推送回合生命周期事实。
//
// 锁内 IO 是有意取舍（审查确认）：设计文档 §5.3.4 要求“锁内只做内存读写”，
// 但 tickAllInner / auditOnce 在持锁期间会调 store.Save 与 AppendLog。原因是状态与落盘
// 必须同源（两阶段改成“锁内取快照、锁外写”会让读者在写完成前看到新状态，恢复路径会
// 重放同一批事件）。atomfile 是原子换名写、单写者，正常情况下亚毫秒；慢盘或杀毒扫描
// 会拉长全引擎互斥，属已知代价，不是可以随手挪走的小事。
package orchestration

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

const (
	dispatchEventName = "orchestration-dispatch"
	changedEventName  = "orchestration-changed"
	stopEventName     = "orchestration-stop"
	arbiterEventName  = "orchestration-arbiter-event"
	handoffEventName  = "orchestration-arbiter-handoff"
	auditEventName    = "orchestration-audit"
)

// SnapshotResult 宿主快照能力的窄接口，避免 internal 包依赖 wipeguard 的类型。
type SnapshotResult struct {
	Mode     string `json:"mode,omitempty"`
	Name     string `json:"name,omitempty"`
	Path     string `json:"path,omitempty"`
	Files    int    `json:"files,omitempty"`
	Bytes    int64  `json:"bytes,omitempty"`
	Skipped  string `json:"skipped,omitempty"`
	Excluded string `json:"excluded,omitempty"`
}

// Deps 宿主注入；引擎本身不 import Wails、不读窗口注册表、不跑 UI。
type Deps struct {
	Emit               func(event string, payload any)
	Notify             func(title, body, payload string)
	SessionExists      func(sessionID string) bool
	WorkspaceAvailable func(workspace string) bool
	Snapshot           func(workspace string) (SnapshotResult, error)
	RunVerify          func(workspace string, spec VerifySpec) VerifyResult
	SessionTokens      func(sessionID string) int64
	Logf               func(level, format string, args ...any)
}

type ticket struct {
	Token           string
	OrchestrationID string
	BatchID         string
	SessionID       string
	Role            string
	Window          string
	Attempt         int
	ExpiresAt       int64
}

type claim struct {
	Token           string
	OrchestrationID string
	BatchID         string
	Window          string
	Attempt         int
	ExpiresAt       int64
}

type eventOut struct {
	name    string
	payload any
}

// Engine 编排引擎。单进程一个实例，多窗口共享。
type Engine struct {
	store *Store
	deps  Deps

	mu           sync.Mutex
	items        map[string]*Orchestration
	tickets      map[string]*ticket
	claims       map[string]*claim
	verifyJobs   map[string]bool
	nextCheck    map[string]int64
	doneNotified map[string]bool
	noticeState  map[string]string

	supervisorCancel context.CancelFunc
	supervisorDone   chan struct{}
	watchdogCancel   context.CancelFunc
	watchdogDone     chan struct{}
	auditorCancel    context.CancelFunc
	auditorDone      chan struct{}
	restartMu        sync.Mutex
	tickWG           sync.WaitGroup
	started          atomic.Bool
	lastTickAt       atomic.Int64
}

// NewEngine 创建引擎。root 由宿主传入（<应用数据>/orchestrations 的父目录）；
// 为空时不回落到任何全局目录——Store.Ensure 会直接报「目录未配置」，
// 比悄悄写到一个猜出来的位置安全。
func (e *Engine) logf(level, format string, args ...any) {
	if e.deps.Logf != nil {
		e.deps.Logf(level, format, args...)
	}
}

func NewEngine(root string, deps Deps) *Engine {
	if deps.RunVerify == nil {
		deps.RunVerify = RunVerifySpec
	}
	// 不再镜像回包级 Logf——Store 持 deps，方法路径走 e.logf / s.logf。
	return &Engine{
		store: NewStore(root, deps), deps: deps,
		items: make(map[string]*Orchestration), tickets: make(map[string]*ticket),
		claims: make(map[string]*claim), verifyJobs: make(map[string]bool),
		nextCheck: make(map[string]int64), doneNotified: make(map[string]bool),
		noticeState: make(map[string]string),
	}
}

// Start 加载全部编排、做冷启动恢复并拉起 supervisor + auditor。
func (e *Engine) Start() error {
	if e.started.Swap(true) {
		return nil
	}
	items, err := e.store.LoadAll()
	if err != nil {
		e.started.Store(false)
		return err
	}
	e.mu.Lock()
	for _, o := range items {
		e.recoverOnLoadLocked(o)
		e.items[o.ID] = o
	}
	e.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	e.supervisorCancel = cancel
	e.supervisorDone = make(chan struct{})
	go e.supervisorLoop(ctx, e.supervisorDone)
	wCtx, wCancel := context.WithCancel(context.Background())
	e.watchdogCancel = wCancel
	e.watchdogDone = make(chan struct{})
	go e.watchdogLoop(wCtx, e.watchdogDone)
	aCtx, aCancel := context.WithCancel(context.Background())
	e.auditorCancel = aCancel
	e.auditorDone = make(chan struct{})
	go e.auditorLoop(aCtx, e.auditorDone)
	e.lastTickAt.Store(nowMs())
	e.logf("info", "orchestration: supervisor 已启动（%d 个编排）", len(items))
	return nil
}

// Stop 取消 supervisor/auditor 并吊销全部票据；磁盘状态保留。
func (e *Engine) Stop() {
	if !e.started.Swap(false) {
		return
	}
	if e.supervisorCancel != nil {
		e.supervisorCancel()
	}
	if e.watchdogCancel != nil {
		e.watchdogCancel()
	}
	if e.auditorCancel != nil {
		e.auditorCancel()
	}
	if e.supervisorDone != nil {
		select {
		case <-e.supervisorDone:
		case <-time.After(5 * time.Second):
			e.logf("warn", "orchestration: supervisor 未在 5s 内退出")
		}
	}
	if e.watchdogDone != nil {
		select {
		case <-e.watchdogDone:
		case <-time.After(5 * time.Second):
			e.logf("warn", "orchestration: watchdog 未在 5s 内退出")
		}
	}
	if e.auditorDone != nil {
		select {
		case <-e.auditorDone:
		case <-time.After(5 * time.Second):
			e.logf("warn", "orchestration: auditor 未在 5s 内退出")
		}
	}
	e.mu.Lock()
	e.tickets = make(map[string]*ticket)
	e.claims = make(map[string]*claim)
	e.mu.Unlock()
}

// workspaceRoot 对损坏/迁移中的状态返回空串而不是 panic：后续鉴权会 fail-closed。
func workspaceRoot(o *Orchestration) string {
	if o == nil || len(o.Workspaces) == 0 {
		return ""
	}
	return o.Workspaces[0]
}

func activeCount(o *Orchestration) int {
	n := 0
	for i := range o.Batches {
		if batchActive(o.Batches[i].Status) {
			n++
		}
	}
	return n
}

func statusLabelForNotice(status string) string {
	switch status {
	case StatusAwaitingUser:
		return "在等你回答"
	case StatusBlocked:
		return "已阻塞"
	case StatusFault:
		return "已进入故障态"
	}
	return status
}

func (e *Engine) notify(title, body, payload string) {
	if e.deps.Notify != nil {
		e.deps.Notify(title, body, payload)
	}
}

func (e *Engine) emit(name string, payload any) {
	if p, ok := payload.(map[string]any); ok && name == changedEventName && p["done"] == true {
		if summary, ok := p["summary"].(Summary); ok {
			e.notify("编排完成", fmt.Sprintf("编排「%s」已完成：%d 个批次全部收尾。", summary.Title, summary.TotalWork), "")
		}
	}
	if e.deps.Emit != nil {
		e.deps.Emit(name, payload)
	}
}
