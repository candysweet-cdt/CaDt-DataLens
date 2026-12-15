// mcp_transport_stdio.go：stdio 传输——启动子进程、接 Job Object、把 stdin/stdout 交给 rpcConn。
//
// 这一坨原先直接躺在 mcpClient.connect 里。P2 抽出来的原因只有一个：HTTP 传输要复用
// 完全相同的会话语义（initialize / tools/list / tools/call），但它在「进程」这一层什么
// 都没有。把这层搬进 transport 后，mcpClient 不再知道 cmd / stdin / Job 的存在。
//
// 三条保留的不变量（搬动容易改坏）：
//  1. stdio 读取结束（EOF / 协议错乱 / 读错误）→ 若非主动关闭，触发 onLost 并 shutdown；
//  2. 进程退出同样触发 onLost（主动 close 时不触发：closing 标记区分「我们关的」和「自己死的」）；
//  3. close 的优雅路径（stdin EOF）→ 超预算强制杀整棵树 → Job 句柄兜底，三级收口不可减。
package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os/exec"
	"strings"
	"sync/atomic"
	"time"

	"datalens/internal/runtimehint"
)

type stdioTransport struct {
	deps Deps
	name string
	cfg  MCPServerConfig

	procCtx    context.Context
	procCancel context.CancelFunc
	cmd        *exec.Cmd
	stdin      io.WriteCloser
	jobClose   func()
	waitDone   chan struct{}
	waitErr    error

	conn       *rpcConn
	stderrLog  *mcpRingBuffer
	stderrDone chan struct{}

	onToolsChanged func()
	onLost         func(reason string)
	closing        atomic.Bool
	overlay        atomic.Pointer[desktopOverlay]

	protocol string
}

func newStdioTransport(name string, cfg MCPServerConfig, deps Deps) *stdioTransport {
	deps.prepareServer(cfg) // spawn 前自愈（三处 spawn 入口共用，放这一处）
	return &stdioTransport{name: name, cfg: cfg, deps: deps, waitDone: make(chan struct{})}
}

func (t *stdioTransport) setOnCallbacks(onToolsChanged func(), onLost func(string)) {
	t.onToolsChanged = onToolsChanged
	t.onLost = onLost
}

func (t *stdioTransport) start(ctx context.Context) error {
	t.procCtx, t.procCancel = context.WithCancel(ctx)
	cmd := exec.CommandContext(t.procCtx, t.cfg.Command, t.cfg.Args...)
	if cwd := strings.TrimSpace(t.cfg.Cwd); cwd != "" {
		cmd.Dir = cwd
	}
	cmd.Env = mcpChildEnv(t.cfg.Env, t.deps.resolveToken)
	mcpHideWindow(cmd)
	cmd.Cancel = func() error { return mcpKillTree(cmd) }
	cmd.WaitDelay = mcpWaitPipeDelay

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("创建 stdout 管道失败：%w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("创建 stderr 管道失败：%w", err)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("创建 stdin 管道失败：%w", err)
	}
	if err := cmd.Start(); err != nil {
		// 启动命令压根不在本机：Go 只会给一句英文的 not found，用户看不出该装什么。
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("启动 MCP server %s 失败：%s", t.name, runtimehint.Missing(t.cfg.Command, "MCP 服务器的启动命令"))
		}
		return fmt.Errorf("启动 MCP server %s 失败：%w", t.name, err)
	}
	t.cmd = cmd
	t.stdin = stdin
	t.stderrLog = &mcpRingBuffer{limit: mcpStderrRingMax}
	t.stderrDone = make(chan struct{})
	if closeJob, jobErr := mcpAttachJob(cmd, IsDesktopWorker(t.cfg)); jobErr != nil {
		t.deps.logf("warn", "MCP %s Job Object 附加失败（taskkill 兜底仍在）：%v", t.name, jobErr)
	} else {
		t.jobClose = closeJob
	}

	t.conn = newRPCConn(stdin, t.onNotification, t.deps, t.procCancel)
	go func() {
		if err := t.conn.serve(stdout); err != nil {
			t.deps.logf("warn", "MCP %s 连接读取结束：%v", t.name, err)
		}
		if !t.closing.Load() && t.onLost != nil {
			t.onLost(t.lostReason("stdout 读取结束（server 可能已退出）"))
		}
		t.conn.shutdown()
	}()
	go func() {
		defer close(t.stderrDone)
		_, _ = io.Copy(t.stderrLog, stderr)
	}()
	go func() {
		t.waitErr = cmd.Wait()
		close(t.waitDone)
		if !t.closing.Load() && t.onLost != nil {
			t.onLost(t.lostReason("server 进程退出"))
		}
	}()
	return nil
}

// lostReason：内置桌面 Worker 以约定的超时退出码结束时标记为可恢复的超时回收；
// 其他情况（急停、异常退出等）保留原原因文本。进程可能尚未退出时等一小段拿退出码。
func (t *stdioTransport) lostReason(fallback string) string {
	if !IsDesktopWorker(t.cfg) {
		return fallback
	}
	select {
	case <-t.waitDone:
	case <-time.After(500 * time.Millisecond):
		return fallback
	}
	if t.cmd != nil && t.cmd.ProcessState != nil && t.cmd.ProcessState.ExitCode() == desktopWorkerTimeoutExitCode {
		return desktopWorkerTimeoutReason
	}
	return fallback
}

func (t *stdioTransport) onNotification(msg *rpcMessage) {
	if msg.Method == "notifications/cadt/desktopOverlay" {
		t.onDesktopOverlay(msg.Params)
		return
	}
	if msg.Method == "notifications/tools/list_changed" && t.onToolsChanged != nil {
		t.onToolsChanged()
	}
}

// 只对内置 Worker 绑定反馈层。暂停确认在截图前同步发回，通知不进入工具路由。
func (t *stdioTransport) onDesktopOverlay(raw json.RawMessage) {
	o := t.overlay.Load()
	if o == nil || t.closing.Load() {
		return
	}
	var p struct {
		Event string
		X, Y  int32
		Seq   uint64
	}
	if json.Unmarshal(raw, &p) != nil {
		return
	}
	switch p.Event {
	case "click", "resume":
		o.handle(p.Event, p.X, p.Y)
	case "suspend":
		o.handle(p.Event, 0, 0)
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := t.notify(ctx, "notifications/cadt/overlaySuspended", p.Seq); err != nil {
			t.deps.logf("warn", "桌面截图反馈层暂停确认失败：%v", err)
		}
	}
}

// desktopCallRetiredError 标记「桌面 Worker 的 tools/call 因超时/取消被传输层主动断开」。
// Error() 保持原始超时文案；管理器用 errors.As 识别并按待机收尾（不当作异常掉线）。
type desktopCallRetiredError struct{ err error }

func (e *desktopCallRetiredError) Error() string { return e.err.Error() }
func (e *desktopCallRetiredError) Unwrap() error { return e.err }

func (t *stdioTransport) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	result, err := t.conn.call(ctx, method, params)
	if err != nil && ctx.Err() != nil && method == "tools/call" && IsDesktopWorker(t.cfg) {
		// 先断开输入让 Worker 松开按键；未退出时由 Job Object 兜底。
		// 这是宿主主动回收进程（阻塞中的 UIA/COM 调用无法安全抢占）：先置 closing
		// 压掉 onLost，由管理器把连接按「待机可唤醒」收尾——不置 workerStopped、
		// 不撤工具，下一次合法调用按需起新 Worker。
		t.closing.Store(true)
		_ = t.stdin.Close()
		select {
		case <-t.waitDone:
		case <-time.After(500 * time.Millisecond):
			t.procCancel()
		}
		return result, &desktopCallRetiredError{err: err}
	}
	return result, err
}

func (t *stdioTransport) notify(ctx context.Context, method string, params any) error {
	return t.conn.notify(ctx, method, params)
}

func (t *stdioTransport) protocolVersion() string { return t.protocol }

func (t *stdioTransport) close() mcpCloseResult {
	t.closing.Store(true)
	if t.stdin != nil {
		_ = t.stdin.Close()
	}
	if t.cmd == nil {
		return mcpCloseResult{CloseConfirmed: true}
	}
	select {
	case <-t.waitDone:
		t.shutdown()
		t.releaseJob()
		return mcpCloseResult{CloseConfirmed: true}
	case <-time.After(t.cfg.closeTimeout()):
		t.procCancel()
		t.releaseJob()
		select {
		case <-t.waitDone:
			t.shutdown()
			return mcpCloseResult{CloseConfirmed: true, CleanupError: "关闭超预算，已强制终止进程树"}
		case <-time.After(mcpCloseForceWait):
			return mcpCloseResult{CloseConfirmed: false, CleanupError: "进程在关闭预算内未退出且未能强制终止"}
		}
	}
}

func (t *stdioTransport) shutdown() {
	if t.conn != nil {
		t.conn.shutdown()
	}
}

func (t *stdioTransport) releaseJob() {
	if t.jobClose != nil {
		t.jobClose()
		t.jobClose = nil
	}
}
