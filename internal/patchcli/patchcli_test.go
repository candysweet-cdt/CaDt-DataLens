package patchcli

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestStrictActions(t *testing.T) {
	for _, args := range [][]string{
		{"--check-patch", "x.patch", "--apply-patch"}, {"--check-patch", "x.patch", "extra.patch"},
		{"--apply-patch", "x.patch", "--partial", "--atomic"}, {"--apply-patch", "x.patch", "--only", ","},
		{"--apply-patch", "x.patch", "--only", "文件.txt,　"},
		{"--check-patch", "x.patch", "--dir", "--json"}, {"--apply-patch", "x.patch", "--dir", "a", "-d", "b"},
		{"--check-patch", "x.patch", "--on-conflict", "abort"}, {"--revert-patch", "test", "--on-conflict", "other"},
		{"--revert-patch", "test", "--only", "name"}, {"--revert-patch", "test", "--ignore-whitespace"},
	} {
		if _, mode, err := ParseArgs(args); !mode || err == nil {
			t.Fatalf("应拒绝：%v", args)
		}
	}
}

func runPreview(t *testing.T, args ...string) (int, patchCLIReport) {
	t.Helper()
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	originalOut := os.Stdout
	os.Stdout = write
	defer func() { os.Stdout = originalOut; _ = read.Close(); _ = write.Close() }()
	o, _, err := ParseArgs(args)
	var code int
	if err != nil {
		code = ReportParseError(args, err)
	} else {
		code = Run(o)
	}
	_ = write.Close()
	b, err := io.ReadAll(read)
	if err != nil {
		t.Fatal(err)
	}
	var report patchCLIReport
	if len(args) > 0 && args[len(args)-1] == "--json" {
		if err := json.Unmarshal(b, &report); err != nil {
			t.Fatalf("非 JSON：%q (%v)", b, err)
		}
		if code != report.ExitCode {
			t.Fatalf("二进制和 JSON 状态不一致：%d %+v", code, report)
		}
	}
	return code, report
}

func TestPatchStatusAndConsent(t *testing.T) {
	root := t.TempDir()
	t.Setenv("APPDATA", root)
	src := filepath.Join(root, "demo.txt")
	file := filepath.Join(root, "普通 样本.patch")
	if err := os.WriteFile(src, []byte("old\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-old\n+new\n"), 0644); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		args  []string
		want  int
		state string
	}{
		{[]string{"--check-patch", file, "--json"}, 0, "checked"},
		{[]string{"--apply-patch", file}, 4, ""},
		{[]string{"--apply-patch", file, "--json"}, 4, "confirmation_required"},
		{[]string{"--revert-patch", "sample", "--json"}, 4, "confirmation_required"},
		{[]string{"--check-patch", file + ".missing", "--json"}, 2, "invalid_args"},
		{[]string{"--check-patch", file, "extra", "--json"}, 2, "invalid_args"},
		{[]string{"--apply-patch", file, "--only", "other.txt", "--json"}, 2, "invalid_args"},
	} {
		code, r := runPreview(t, tc.args...)
		if code != tc.want || r.Status != tc.state || r.Applied != 0 {
			t.Fatalf("%v 返回 %d %+v", tc.args, code, r)
		}
		if r.Status == "checked" && (r.Applicable != 1 || r.Root != root) {
			t.Fatalf("预检根目录错误: %+v", r)
		}
		if data, err := os.ReadFile(src); err != nil || string(data) != "old\n" {
			t.Fatal("预览不得写入")
		}
	}
}
