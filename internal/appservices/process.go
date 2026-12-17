package appservices

// 进程的启动/停止/日志与健康检查。进程启停复用 procctl（取消杀整棵进程树），
// 防黑窗走 executil；本文件不出现平台相关符号。

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"datalens/internal/envvars"
	"datalens/internal/executil"
	"datalens/internal/procctl"
)

// start 启动一个服务。状态为 running/starting 时幂等返回。
func (r *Registry) start(svc *service) error {
	svc.mu.Lock()
	if svc.state == StateRunning || svc.state == StateStarting {
		svc.mu.Unlock()
		return nil
	}
	svc.state = StateStarting
	svc.reason = ""
	svc.lastError = ""
	svc.stopping = false
	svc.mu.Unlock()

	// 工作目录先校验再起进程：cwd 不存在时 Windows 的 CreateProcess 只会回
	// "The directory name is invalid"，看不出是哪个目录缺了，插件作者只能猜。
	dir := strings.TrimSpace(svc.spec.Cwd)
	if dir != "" {
		info, statErr := os.Stat(dir)
		if statErr != nil {
			return r.markStartFailed(svc, ReasonCwdMissing, fmt.Errorf("工作目录不可用：%s（%v）", dir, statErr))
		}
		if !info.IsDir() {
			return r.markStartFailed(svc, ReasonCwdMissing, fmt.Errorf("工作目录不是目录：%s", dir))
		}
	}

	// 运行时：裸名字先看 <PluginDir>/runtime/，其次 PATH；requires 逐条探测版本。
	exe, err := resolveServiceExecutable(svc.spec)
	if err != nil {
		return r.markStartFailed(svc, ReasonSpawnFailed, err)
	}
	if err := checkRequirements(svc.spec.Requires, runtimeRootOf(svc.spec)); err != nil {
		reason := ReasonMissingRuntime
		if errors.Is(err, errVersionTooLow) {
			reason = ReasonVersionMismatch
		}
		return r.markStartFailed(svc, reason, err)
	}

	// 端口：宿主分配后以环境变量注入，healthURL 的 {PORT} 用同一端口替换。
	portEnv, healthURL, portErr := allocatePorts(svc.spec)
	if portErr != nil {
		return r.markStartFailed(svc, ReasonPortUnavailable, portErr)
	}

	// ctx 必须先于 exec 创建：procctl.ApplyCancel 会写 cmd.Cancel，而 os/exec 只接受
	// 「由 CommandContext 创建」的命令带 Cancel，裸 exec.Command 会在 cmd.Start()
	// 直接报 "command with a non-nil Cancel was not created with CommandContext"。
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, exe, svc.spec.Args...)
	procctlApplyCancel(cmd)
	cmd.Dir = dir
	env := envvars.SanitizeChildEnv(os.Environ())
	if len(portEnv) > 0 {
		env = append(env, portEnv...)
	}
	cmd.Env = env
	executilHideWindow(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return r.markStartFailed(svc, ReasonSpawnFailed, err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		return r.markStartFailed(svc, ReasonSpawnFailed, err)
	}

	if err := procctlRegister(procIDPrefix+svc.spec.ID, cancel); err != nil {
		cancel()
		return r.markStartFailed(svc, ReasonSpawnFailed, err)
	}
	if err := cmd.Start(); err != nil {
		procctlStop(procIDPrefix + svc.spec.ID)
		return r.markStartFailed(svc, ReasonSpawnFailed, err)
	}

	svc.mu.Lock()
	svc.pid = cmd.Process.Pid
	svc.startedAt = time.Now().UnixMilli()
	svc.state = StateRunning
	svc.healthURL = healthURL
	svc.healthOK = healthURL == ""
	svc.healthFailed = false // 新一轮启动，上一轮的健康判死标记不能带过来
	svc.stopping = false
	healthCtx, healthCancel := context.WithCancel(ctx)
	svc.healthCancel = healthCancel
	svc.mu.Unlock()

	go r.pumpOutput(svc, stdout)
	go r.pumpOutput(svc, stderr)
	go r.watchProcess(svc, cmd, ctx, healthCancel)
	if healthURL != "" {
		go r.watchHealth(svc, healthCtx)
	}
	r.logf("info", "后台服务 %s 已启动（pid %d）", svc.spec.ID, svc.pid)
	return nil
}

// markStartFailed 记录启动失败。reason 是给用户/插件看的分类，err 保留原文。
func (r *Registry) markStartFailed(svc *service, reason string, err error) error {
	svc.mu.Lock()
	svc.state = StateFailed
	svc.pid = 0
	svc.reason = reason
	svc.lastError = err.Error()
	svc.mu.Unlock()
	return fmt.Errorf("启动服务 %s 失败：%w", svc.spec.ID, err)
}

// stopLocked 停止服务。调用方必须持有 r.mu；本函数只操作 svc.mu，不回拿 r.mu。
func (r *Registry) stopLocked(svc *service) {
	svc.mu.Lock()
	wasActive := svc.state != StateStopped
	svc.stopping = true
	if svc.healthCancel != nil {
		svc.healthCancel()
		svc.healthCancel = nil
	}
	svc.mu.Unlock()
	if !wasActive {
		return
	}
	procctlStop(procIDPrefix + svc.spec.ID)
	svc.mu.Lock()
	svc.state = StateStopped
	svc.pid = 0
	svc.reason = ""
	svc.lastError = ""
	svc.healthOK = svc.spec.HealthURL == ""
	svc.healthURL = svc.spec.HealthURL
	svc.mu.Unlock()
	r.logf("info", "后台服务 %s 已停止", svc.spec.ID)
}

const (
	// 单条记录也有独立上限：即使插件将整个环形缓冲配得很大，也不能让一次
	// 长时间无换行的输出在 stdout / stderr 读取协程里积攒任意多字节。
	maxServiceLogRecordBytes = 256 << 10
	serviceLogTruncated      = "… [截断]"
)

func serviceLogPayloadLimit(capacity int) int {
	if capacity <= 1 {
		return 0
	}
	return min(capacity-1, maxServiceLogRecordBytes) // 留出每条记录的换行开销
}

// pumpOutput 按行读取子进程输出。用 ReadSlice 消费固定大小的片段，保留有界
// 前缀；超出的尾部仍及时排空，不阻塞子进程，也不把同一行误报成多条日志。
func (r *Registry) pumpOutput(svc *service, reader io.Reader) {
	br := bufio.NewReader(reader)
	limit := serviceLogPayloadLimit(svc.spec.LogCapBytes)
	var line []byte
	truncated := false
	for {
		fragment, err := br.ReadSlice('\n')
		if n := len(fragment); n > 0 && fragment[n-1] == '\n' {
			fragment = fragment[:n-1]
		}
		keep := min(len(fragment), limit-len(line))
		line = append(line, fragment[:keep]...)
		// 仅溢出行末 CR 不算丢失内容：保留原先剥离 CR/LF 的行为。
		truncated = truncated || len(bytes.TrimLeft(fragment[keep:], "\r")) > 0
		if err == bufio.ErrBufferFull {
			continue
		}
		if truncated && limit > 0 {
			svc.appendLog(formatTruncatedServiceLog(string(line), limit))
		} else if text := bytes.TrimRight(line, "\r"); len(text) != 0 {
			svc.appendLog(string(text))
		}
		if err != nil {
			return // EOF 或读错误前的最后一段已处理
		}
		line = line[:0]
		truncated = false
	}
}

func formatTruncatedServiceLog(prefix string, limit int) string {
	if limit < len(serviceLogTruncated) {
		return "..."[:min(limit, 3)]
	}
	prefix = prefix[:min(len(prefix), limit-len(serviceLogTruncated))]
	for len(prefix) > 0 {
		r, size := utf8.DecodeLastRuneInString(prefix)
		if r != utf8.RuneError || size > 1 {
			break
		}
		// 不把被截在中间的 UTF-8 字符残片展示给用户。
		prefix = prefix[:len(prefix)-1]
	}
	return prefix + serviceLogTruncated
}

func (s *service) appendLog(line string) {
	limit := serviceLogPayloadLimit(s.spec.LogCapBytes)
	if limit == 0 || line == "" {
		return
	}
	if len(line) > limit {
		line = formatTruncatedServiceLog(line, limit)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	size := len(line) + 1
	for s.logBytes > s.spec.LogCapBytes-size {
		s.logBytes -= len(s.logs[0]) + 1
		s.logs[0] = "" // 解除底层切片对已淘汰字符串的引用
		s.logs = s.logs[1:]
	}
	s.logs = append(s.logs, line)
	s.logBytes += size
}

// watchProcess 等待进程退出：自然退出（非主动停止）标记 failed；主动停止的收尾由 stopLocked 完成。
func (r *Registry) watchProcess(svc *service, cmd *exec.Cmd, ctx context.Context, healthCancel context.CancelFunc) {
	err := cmd.Wait()
	defer healthCancel()
	defer procctlStop(procIDPrefix + svc.spec.ID)
	svc.mu.Lock()
	defer svc.mu.Unlock()
	if svc.stopping {
		return
	}
	svc.state = StateFailed
	svc.pid = 0
	// 健康检查判死后是我们主动杀的：保留"健康检查连续失败"这个更准确的原因，
	// 不要被退出码文案覆盖。
	if !svc.healthFailed {
		svc.reason = ReasonExited
		if err != nil {
			svc.lastError = err.Error()
		} else {
			svc.lastError = "进程已退出"
		}
	}
	svc.healthOK = false
	r.logf("warn", "后台服务 %s 意外退出：%s", svc.spec.ID, svc.lastError)
}

// watchHealth 定期探活；连续失败 healthFailThreshold 次置 failed。进程已退出时本协程随 healthCancel 结束。
func (r *Registry) watchHealth(svc *service, ctx context.Context) {
	svc.mu.Lock()
	url := svc.healthURL
	svc.mu.Unlock()
	if url == "" {
		return
	}
	interval := time.Duration(svc.spec.PollIntervalMs) * time.Millisecond
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	fails := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		ok := r.probe(url)
		svc.mu.Lock()
		if svc.stopping || svc.state != StateRunning {
			svc.mu.Unlock()
			return
		}
		if ok {
			fails = 0
			svc.healthOK = true
		} else {
			fails++
			svc.healthOK = false
			if fails >= healthFailThreshold {
				svc.state = StateFailed
				svc.reason = ReasonHealthTimeout
				svc.lastError = "健康检查连续失败：" + url
				svc.healthFailed = true
				svc.mu.Unlock()
				r.logf("warn", "%s", svc.lastError)
				// 判死之后必须把进程收掉：否则 procctl 的任务 id 一直被占，
				// 用户点 Start 只会反复报"任务 id 已在运行"，服务再也起不来。
				// 这里只杀进程（不置 stopped），由 watchProcess 完成退出收尾。
				procctlStop(procIDPrefix + svc.spec.ID)
				return
			}
		}
		lastErr := svc.lastError
		svc.mu.Unlock()
		_ = lastErr
	}
}

func (r *Registry) probe(url string) bool {
	resp, err := r.client.Get(url)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	return resp.StatusCode < 500
}

// allocatePort 取一个本机空闲端口（在 127.0.0.1:0 上监听后立即关闭）。
// 这是 var：单测可替换，不依赖真实端口占用情况。
var allocatePort = func() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		return 0, fmt.Errorf("无法读取分配的端口")
	}
	return addr.Port, nil
}

// allocatePorts 为每条端口声明分配一个端口，返回环境变量条目与替换过 {PORT} 的探活地址。
//
// 已知竞态：取到端口到子进程 bind 之间可能被别的进程抢占。这里不做自动重分配
// （重启进程会与 Registry 锁、健康检查协程纠缠），而是让健康检查连续失败后给出
// ReasonPortUnavailable 之外的明确 lastError，由用户在设置页点「启动」重试。
func allocatePorts(spec Spec) ([]string, string, error) {
	healthURL := spec.HealthURL
	if len(spec.Ports) == 0 {
		return nil, healthURL, nil
	}
	env := make([]string, 0, len(spec.Ports))
	for _, binding := range spec.Ports {
		port, err := allocatePort()
		if err != nil {
			return nil, "", fmt.Errorf("服务 %s 无法分配端口（%s）：%v", spec.ID, binding.Env, err)
		}
		text := strconv.Itoa(port)
		env = append(env, binding.Env+"="+text)
		if binding.Health && healthURL != "" {
			healthURL = strings.ReplaceAll(healthURL, "{PORT}", text)
		}
	}
	return env, healthURL, nil
}

// 以下 indirection 便于单测替换（避免在测试里真起进程）；默认指向真实实现。
var (
	procctlApplyCancel = procctl.ApplyCancel
	executilHideWindow = executil.HideCommandWindow
	procctlRegister    = procctl.Register
	procctlStop        = procctl.Stop
)
