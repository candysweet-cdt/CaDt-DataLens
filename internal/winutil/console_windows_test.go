//go:build windows

package winutil

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"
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
