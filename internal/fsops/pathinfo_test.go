package fsops

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestGetPathInfo(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "sample.json")
	if err := os.WriteFile(file, []byte("{\"a\":1}"), 0o644); err != nil {
		t.Fatal(err)
	}
	f := &FS{}
	info, err := f.GetPathInfo(file)
	if err != nil {
		t.Fatal(err)
	}
	if info.Name != "sample.json" || info.IsDir || info.Size != 7 {
		t.Fatalf("unexpected info: %+v", info)
	}
	if info.Modified <= 0 {
		t.Fatalf("expected modified time, got %d", info.Modified)
	}
	if info.ReadOnly {
		t.Fatalf("expected writable file")
	}
	if _, err := f.GetPathInfo(""); err == nil {
		t.Fatal("expected error for empty path")
	}
	if _, err := f.GetPathInfo(filepath.Join(dir, "missing.json")); err == nil {
		t.Fatal("expected error for missing file")
	}
}

// 空路径与不存在的路径必须是「明确不存在」（ErrPathNotFound），调用方据此才敢清登记：
// 隔离区自愈只认这一类错误，其它错误一律按「暂时读不到」处理（2026-12-01 事故）。
func TestGetPathInfoNotFoundIsDistinguishable(t *testing.T) {
	dir := t.TempDir()
	f := &FS{}

	cases := []struct {
		name string
		path string
	}{
		{"空路径", ""},
		{"不存在的文件", filepath.Join(dir, "missing.json")},
		{"不存在的目录", filepath.Join(dir, "no-such-dir")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := f.GetPathInfo(tc.path)
			if err == nil {
				t.Fatalf("expected error for %q", tc.path)
			}
			if !errors.Is(err, ErrPathNotFound) {
				t.Fatalf("expected ErrPathNotFound, got %v", err)
			}
			if got := err.Error(); len(got) < len("path-not-found:") || got[:len("path-not-found:")] != "path-not-found:" {
				t.Fatalf("error must keep the path-not-found: prefix (frontend matches it), got %q", got)
			}
		})
	}

	// 存在但读不到的路径不能是 ErrPathNotFound：否则「临时失败」会被当成删除。
	file := filepath.Join(dir, "ok.json")
	if err := os.WriteFile(file, []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := f.GetPathInfo(file); err != nil {
		t.Fatalf("existing file must succeed: %v", err)
	}
}
