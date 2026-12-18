package convertcli

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWriteConversionResultsStdout(t *testing.T) {
	for _, tc := range []struct {
		name, content, want string
	}{
		{"补一个换行", "x: 1", "x: 1\n"},
		{"保留原有 LF", "x: 1\n", "x: 1\n"},
		{"保留原有 CRLF", "x: 1\r\n", "x: 1\r\n"},
		{"空内容仍输出换行", "", "\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code, err := WriteConversionResults(Payload{
				Stdout:  true,
				Results: []Result{{Content: tc.content}},
			}, &stdout, &stderr)
			if code != 0 || err != nil {
				t.Fatalf("退出码 = %d，错误 = %v", code, err)
			}
			if stdout.String() != tc.want || stderr.String() != "完成。\n" {
				t.Fatalf("stdout = %q，stderr = %q", stdout.String(), stderr.String())
			}
		})
	}
}

func TestWriteConversionResultsFiles(t *testing.T) {
	dir := t.TempDir()
	output := filepath.Join(dir, "input.yaml")
	var stdout, stderr bytes.Buffer
	code, err := WriteConversionResults(Payload{
		Results: []Result{{Input: "input.json", Output: output, Content: "x: 1"}},
	}, &stdout, &stderr)
	if code != 0 || err != nil {
		t.Fatalf("退出码 = %d，错误 = %v", code, err)
	}
	got, err := os.ReadFile(output)
	if err != nil || string(got) != "x: 1" {
		t.Fatalf("目标文件内容 = %q，错误 = %v", got, err)
	}
	if stdout.Len() != 0 || !strings.HasSuffix(stderr.String(), "完成，共写入 1 个文件。\n") {
		t.Fatalf("stdout = %q，stderr = %q", stdout.String(), stderr.String())
	}
}

func TestWriteConversionResultsContinuesAfterFailure(t *testing.T) {
	dir := t.TempDir()
	blocker := writeFixture(t, dir, "not-a-directory", "原内容")
	cases := []struct {
		name, wantDiagnostic string
		first                Result
	}{
		{"转换失败", "转换失败 broken.json：无效内容", Result{Input: "broken.json", Error: "无效内容"}},
		{"写入失败", "写入失败", Result{Input: "blocked.json", Output: filepath.Join(blocker, "blocked.yaml")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			output := filepath.Join(t.TempDir(), "good.yaml")
			var stdout, stderr bytes.Buffer
			code, err := WriteConversionResults(Payload{
				Results: []Result{
					tc.first,
					{Input: "good.json", Output: output, Content: "ok: true"},
					{Input: "also-broken.json", Error: "后续错误"},
				},
			}, &stdout, &stderr)
			if code != 1 || err == nil {
				t.Fatalf("退出码 = %d，错误 = %v，期望退出码 1 和首个错误", code, err)
			}
			if tc.first.Error != "" {
				if err.Error() != tc.first.Error {
					t.Fatalf("首个错误 = %q，期望 %q", err, tc.first.Error)
				}
			} else {
				var pathErr *os.PathError
				if !errors.As(err, &pathErr) {
					t.Fatalf("首个错误应为文件写入错误，实际 %v", err)
				}
			}
			got, readErr := os.ReadFile(output)
			if readErr != nil || string(got) != "ok: true" {
				t.Fatalf("后续转换应落盘，内容 = %q，错误 = %v", got, readErr)
			}
			report := stderr.String()
			if !strings.Contains(report, tc.wantDiagnostic) || !strings.Contains(report, "后续错误") ||
				!strings.HasSuffix(report, "批次未全部成功：已输出 1，失败 2，未尝试输出 0。\n") {
				t.Fatalf("stderr = %q", report)
			}
		})
	}
}
