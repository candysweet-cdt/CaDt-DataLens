package gitguard

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"datalens/internal/atomfile"
	"datalens/internal/envvars"
	"datalens/internal/executil"
	"datalens/internal/procctl"
)

// spawn.go：守卫进程的真实实现与默认 IO 接缝。与命令桥共用同一套子进程能力
// （隐藏窗口、进程树取消、输出上限），但**只继承净化后的环境**——守卫不需要
// 用户注入的环境变量，把密钥带进一个只做文本判定的进程里没有任何收益。

// guardOutputCap 守卫的 stdout/stderr 都很短（拦截文案 + Node 报错），128 KB 足够。
const guardOutputCap = 128 << 10

func defaultLookPath(name string) (string, error) { return exec.LookPath(name) }

func defaultStatFile(path string) (bool, error) {
	info, err := os.Stat(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return !info.IsDir(), nil
}

func defaultReadScript(path string) ([]byte, error) { return os.ReadFile(path) }

// defaultWriteScript 原子写 + 0600：脚本只有本应用与本机用户需要读它。
func defaultWriteScript(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return atomfile.WriteFileAtomicMode(path, data, 0o600)
}

// spawnNode 以进程参数启动 Node（不经过 shell），负载走 stdin。
// 命令文本不进 argv：argv 在进程列表里是可见的，而命令可能含令牌与内联脚本。
func spawnNode(nodeExe, script, payload string, timeoutMs int) SpawnResult {
	if err := procctl.NormalizeArgs(nodeExe, []string{script}); err != nil {
		return SpawnResult{Err: err}
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, nodeExe, script)
	procctl.ApplyCancel(cmd)
	// 故意不设 cmd.Dir：守卫是纯文本判定，读不到任何文件；把被检命令的 cwd 继承过来
	// 只会多出「那个目录已经不存在 → 守卫起不来 → 命令被拒」这种风马牛不相及的失败。
	cmd.Env = envvars.SanitizeChildEnv(os.Environ())
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.Stdin = bytes.NewBufferString(payload)
	executil.HideCommandWindow(cmd)
	err := cmd.Run()
	res := SpawnResult{Stderr: limited(stderr.String())}
	if ctx.Err() == context.DeadlineExceeded {
		res.TimedOut = true
		return res
	}
	// 非 ExitError = 根本没起来（Node 被删、路径失效）；ExitError 的退出码是判定信号，
	// 不当错误处理（交 classify 分档）。
	var exitErr *exec.ExitError
	switch {
	case err == nil:
	case errors.As(err, &exitErr):
		res.Code = exitErr.ExitCode()
	default:
		res.Err = err
	}
	return res
}

func limited(text string) string {
	if len(text) <= guardOutputCap {
		return text
	}
	return text[:guardOutputCap]
}
