// arbitrate.go：单一终态仲裁——正常完成、超时、Ctrl+C、窗口意外关闭竞争时只落定一次。
package agentcli

import (
	"fmt"
	"sync"
	"time"
)

// Arbiter 是本次运行的终态收口点。根壳在窗口回报、超时、取消、收尾兜底四条路径上都调它，
// 谁先到谁定；后续到达的上报一律判过期丢弃（方案 §3.2「正常完成与取消竞争时只确认一次」）。
type Arbiter struct {
	mu      sync.Mutex
	runID   string
	settled bool
	result  Result
	done    chan struct{}
}

// NewArbiter 绑定本次运行的标识；标识不合法时拒绝构造（宁可在启动前失败，
// 也不要产出无法与临时目录对应上的终态）。
func NewArbiter(runID string) (*Arbiter, error) {
	if !ValidRunID(runID) {
		return nil, fmt.Errorf("%w：%q", ErrBadRunID, runID)
	}
	return &Arbiter{runID: runID, done: make(chan struct{})}, nil
}

// Submit 收前端窗口的回报：只认本次 runID 与协议内的终态，且只接受第一条。
// 返回 false 表示被丢弃（越界来源、重复上报、或已有终态）。
func (a *Arbiter) Submit(r Result) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.settled || r.RunID != a.runID || !r.Status.Known() {
		return false
	}
	a.settleLocked(r)
	return true
}

// SettleLocal 由 Go 侧发起终态（超时、取消、启动或收尾异常），带本次 runID 直接落定。
// message 走脱敏通道，原始异常文本不直接进终端协议。
func (a *Arbiter) SettleLocal(status Status, message string, elapsed time.Duration) bool {
	r, err := NewResult(a.runID, status, elapsed)
	if err != nil {
		return false
	}
	if message != "" {
		r = r.WithMessage(message)
	}
	return a.Submit(r)
}

// Settled 返回已落定的终态（未落定时第二个返回值为 false）。
func (a *Arbiter) Settled() (Result, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.result, a.settled
}

// Wait 在终态落定时关闭；调用方用它替代轮询。
func (a *Arbiter) Wait() <-chan struct{} {
	return a.done
}

// RunID 是仲裁绑定的运行标识。
func (a *Arbiter) RunID() string { return a.runID }

func (a *Arbiter) settleLocked(r Result) {
	a.result = r
	a.settled = true
	close(a.done)
}
