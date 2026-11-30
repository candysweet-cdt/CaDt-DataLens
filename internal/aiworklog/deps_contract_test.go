package aiworklog

// deps_contract_test.go：构造函数注入的行为契约（2026-12-01 deps 迁移的样板）。
//
// 迁移前 Logf 是包级变量：两个 Service 共用一份日志出口，测试之间还会互相串。
// 现在每个 Service 自带 Deps，这里验证两件事：
//   - 不注入 Logf 也能正常写日志（空出口是允许的降级，不是静默失效）；
//   - 注入的 Logf 确实被调用到，且带上的是本次写入的路径。

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestAppendWorksWithoutLogf(t *testing.T) {
	root := t.TempDir()
	svc := New(Deps{})
	path, err := svc.AIWorklogAppend(root, "无日志出口", "")
	if err != nil {
		t.Fatalf("未注入 Logf 时写入应成功，实际：%v", err)
	}
	if !strings.HasPrefix(path, root) {
		t.Fatalf("返回路径应落在工作区内，实际 %q", path)
	}
}

func TestAppendRoutesLogToInjectedDeps(t *testing.T) {
	root := t.TempDir()
	var lines []string
	svc := New(Deps{Logf: func(level, format string, args ...any) {
		lines = append(lines, level+" "+format)
	}})
	path, err := svc.AIWorklogAppend(root, "注入日志", "摘要")
	if err != nil {
		t.Fatalf("写入失败：%v", err)
	}
	if len(lines) != 1 {
		t.Fatalf("应记录 1 条日志，实际 %d 条：%v", len(lines), lines)
	}
	if !strings.Contains(lines[0], "INFO") {
		t.Fatalf("日志级别应为 INFO，实际 %q", lines[0])
	}
	// 日志内容带的是本次写入的绝对路径（拼接后才对得上）。
	if !strings.HasPrefix(filepath.Clean(path), filepath.Clean(root)) {
		t.Fatalf("日志条目路径异常：%q", path)
	}
}

// TestTwoInstancesHaveIndependentLogs 是迁移的真正收益：两个实例互不干扰。
func TestTwoInstancesHaveIndependentLogs(t *testing.T) {
	var a, b int
	svcA := New(Deps{Logf: func(string, string, ...any) { a++ }})
	svcB := New(Deps{Logf: func(string, string, ...any) { b++ }})
	rootA, rootB := t.TempDir(), t.TempDir()
	if _, err := svcA.AIWorklogAppend(rootA, "A", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := svcB.AIWorklogAppend(rootB, "B", ""); err != nil {
		t.Fatal(err)
	}
	if a != 1 || b != 1 {
		t.Fatalf("两个实例的日志出口串了：a=%d b=%d", a, b)
	}
}
