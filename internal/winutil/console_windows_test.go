//go:build windows

package winutil

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestAttachParentConsoleKeepsRedirectedOutput(t *testing.T) {
	const child = "CADT_TEST_ATTACH_PARENT_CONSOLE"
	if os.Getenv(child) == "1" {
		sameFiles := attachConsoleKeepsStandardFiles()
		// 实际转换会在 WebView2 初始化期间触发 GC，回收被替换的 os.File。
		runtime.GC()
		runtime.GC()
		if _, err := io.WriteString(os.Stdout, "converted\n"); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(3)
		}
		if _, err := io.WriteString(os.Stderr, "done\n"); err != nil {
			os.Exit(4)
		}
		if !sameFiles {
			os.Exit(5)
		}
		os.Exit(0)
	}

	for _, name := range []string{"管道", "文件"} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestAttachParentConsoleKeepsRedirectedOutput$")
			cmd.Env = append(os.Environ(), child+"=1")
			var stdout, stderr bytes.Buffer
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			if name == "文件" {
				output := filepath.Join(t.TempDir(), "stdout.txt")
				file, err := os.Create(output)
				if err != nil {
					t.Fatal(err)
				}
				cmd.Stdout = file
				runErr := cmd.Run()
				closeErr := file.Close()
				if runErr != nil {
					t.Fatalf("重定向子进程失败：%v，stderr=%q", runErr, stderr.String())
				}
				if closeErr != nil {
					t.Fatal(closeErr)
				}
				body, err := os.ReadFile(output)
				if err != nil {
					t.Fatal(err)
				}
				stdout.Write(body)
			} else if err := cmd.Run(); err != nil {
				t.Fatalf("重定向子进程失败：%v，stdout=%q，stderr=%q", err, stdout.String(), stderr.String())
			}
			if stdout.String() != "converted\n" || stderr.String() != "done\n" {
				t.Fatalf("stdout=%q，stderr=%q", stdout.String(), stderr.String())
			}
		})
	}
}

func attachConsoleKeepsStandardFiles() bool {
	stdout, stderr := os.Stdout, os.Stderr
	AttachParentConsole()
	AttachParentConsole()
	return stdout == os.Stdout && stderr == os.Stderr
}

func TestBindMissingRuntimeStderr(t *testing.T) {
	const childMode = "CADT_TEST_RUNTIME_STDERR_MODE"
	const childPath = "CADT_TEST_RUNTIME_STDERR_PATH"
	if mode := os.Getenv(childMode); mode != "" {
		runRuntimeStderrChild(t, mode, os.Getenv(childPath))
		return
	}

	for _, mode := range []string{"preserve", "missing"} {
		t.Run(mode, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "runtime.txt")
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestBindMissingRuntimeStderr$")
			cmd.Env = append(os.Environ(), childMode+"="+mode, childPath+"="+path)
			output, runErr := cmd.CombinedOutput()
			body, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("读取子进程日志失败：%v，进程=%v，输出=%q", err, runErr, output)
			}
			if mode == "preserve" {
				if runErr != nil || len(body) != 0 || !bytes.Contains(output, []byte("original stderr")) {
					t.Fatalf("已有 stderr 失效：err=%v，文件=%q，子进程输出=%q", runErr, body, output)
				}
				return
			}
			var exitErr *exec.ExitError
			if !errors.As(runErr, &exitErr) || exitErr.ExitCode() != 2 {
				t.Fatalf("应由 Windows 异常结束子进程：%v，输出=%q", runErr, output)
			}
			const prefix = "app log before exception\n"
			if text := string(body); !strings.HasPrefix(text, prefix) || !strings.Contains(text, "Exception 0xe0000206") ||
				!strings.Contains(text, "runRuntimeStderrChild") {
				t.Fatalf("同次运行日志应含原始内容和异常堆栈，实际 %q", text)
			}
		})
	}
}

func runRuntimeStderrChild(t *testing.T, mode, path string) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if mode == "missing" {
		if err := windows.SetStdHandle(windows.STD_ERROR_HANDLE, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString("app log before exception\n"); err != nil {
			t.Fatal(err)
		}
	}
	bound, err := BindMissingRuntimeStderr(f)
	if err != nil || bound != (mode == "missing") {
		t.Fatalf("绑定结果 bound=%v, err=%v", bound, err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if mode == "preserve" {
		_, _ = fmt.Fprintln(os.Stderr, "original stderr")
		os.Exit(0)
	}
	// 只在测试子进程上模拟原生异常，包括应用日志先关闭的退出边界。
	windows.SetErrorMode(2) // SEM_NOGPFAULTERRORBOX
	kernel32.NewProc("RaiseException").Call(0xe0000206, 1, 0, 0)
	t.Fatal("模拟的原生异常意外返回")
}
