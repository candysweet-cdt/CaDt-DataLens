//go:build windows

package gitinfo

// git_cancel_windows_test.go：gitRun 的超时取消必须杀整棵进程树（Gitee issue IL0NFQ 的回归钉）。
//
// 用 cmd.exe + ping 复现 Git for Windows 的「wrapper + 子进程」结构：wrapper 被 Kill 后，
// 子进程仍握着 stdout 写端，只靠默认的 Process.Kill 会让 cmd.Wait 一直等到 WaitDelay 才返回。

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestApplyGitCancelWiresCancelAndWaitDelay(t *testing.T) {
	cmd := exec.Command("git", "--version")
	applyGitCancel(cmd)
	if cmd.Cancel == nil {
		t.Fatal("applyGitCancel 必须设置 cmd.Cancel，否则超时只 Kill 直接子进程、留下孤儿 git")
	}
	if cmd.WaitDelay != gitKillGrace {
		t.Fatalf("WaitDelay = %v, want %v", cmd.WaitDelay, gitKillGrace)
	}
}

func TestApplyGitCancelKillsProcessTreeOnTimeout(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	// cmd.exe 是 wrapper，ping 才是握着 stdout 写端的子进程
	cmd := exec.CommandContext(ctx, "cmd", "/c", "ping -n 60 127.0.0.1")
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	applyGitCancel(cmd)
	started := time.Now()
	err := cmd.Run()
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("超时后 Run 必须返回错误")
	}
	// 只 Kill 直接子进程时最少要陪跑一个 WaitDelay（3s）；杀整棵树应该几百毫秒就收口
	if elapsed >= 2*time.Second {
		t.Fatalf("超时取消耗时 %v：进程树没被终止，子进程仍握着输出管道", elapsed)
	}
}
