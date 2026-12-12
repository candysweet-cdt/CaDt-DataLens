package aichat

// AI 流的宿主状态与故障边界：按 sessionId 记录取消句柄和空闲看门狗，捕获请求及投递异常。
// 协议构造与 SSE 解码在 internal/aitransport。

import (
	"context"
	"errors"
	"runtime/debug"
	"sync"
	"time"

	"datalens/internal/aitransport"
)

type aiStreamEntry struct {
	ctx      context.Context
	cancel   context.CancelCauseFunc
	watchdog *time.Timer
	// idle 是本次请求实际生效的空闲超时：AITouchStream 用它重置看门狗，
	// 否则会用全局默认值覆盖用户配置（配 30s 被放大、配 3600s 被缩短）。
	idle time.Duration
}

var aiStreams = struct {
	sync.Mutex
	entries map[string]*aiStreamEntry
}{entries: make(map[string]*aiStreamEntry)}

// AttachWatchdog 为当前请求挂载空闲看门狗，并返回解除本次挂载的函数。
func AttachWatchdog(ctx context.Context, id string, watchdog *time.Timer, idle time.Duration) func() {
	aiStreams.Lock()
	defer aiStreams.Unlock()
	entry := aiStreams.entries[id]
	if entry == nil || entry.ctx != ctx {
		return nil
	}
	entry.watchdog = watchdog
	entry.idle = idle
	return func() {
		aiStreams.Lock()
		defer aiStreams.Unlock()
		if aiStreams.entries[id] == entry && entry.watchdog == watchdog {
			entry.watchdog = nil
		}
	}
}

var errStreamPanic = errors.New("AI 请求内部异常，请查看运行日志")

// recoverStream 隔离请求协程的异常，让失败回合走现有的 ai-error 收尾。
func (c *Chat) recoverStream(id string) {
	if failure := recover(); failure != nil {
		c.logf("error", "AI 流 panic（会话=%q，阶段=请求协程）：%v\n%s", id, failure, debug.Stack())
		c.emitPanickedStream(id)
	}
}

func (c *Chat) emitPanickedStream(id string) {
	c.emit(id, aitransport.EventError, aitransport.ErrorPayload{Id: id, Message: errStreamPanic.Error()})
}

// emit 在执行投递的协程里恢复。增量可能从 time.AfterFunc 发出，
// 请求协程的 recover 无法捕获这条路径，也需要在错误通知再次失败时保留堆栈。
func (c *Chat) emit(id, event string, payload any) (ok bool) {
	defer func() {
		if failure := recover(); failure != nil {
			c.logf("error", "AI 流 panic（会话=%q，事件=%s）：%v\n%s", id, event, failure, debug.Stack())
			ok = false
		}
	}()
	if c.deps.Emit != nil {
		c.deps.Emit(event, payload)
	}
	return true
}
