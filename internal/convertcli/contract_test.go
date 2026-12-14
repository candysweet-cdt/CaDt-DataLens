package convertcli

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestBatchPaths(t *testing.T) {
	dir := t.TempDir()
	for _, d := range []string{"甲", "乙", "目标"} {
		if err := os.Mkdir(filepath.Join(dir, d), 0755); err != nil {
			t.Fatal(err)
		}
	}
	a := writeFixture(t, dir, "甲/同名.json", "{}")
	b := writeFixture(t, dir, "乙/同名.json", "{}")
	dest := filepath.Join(dir, "目标")
	for _, flag := range [][]string{nil, {"--force"}} {
		args := append([]string{"--convert", a, filepath.ToSlash(b), "-t", "yaml", "-o", dest}, flag...)
		if _, _, err := ParseArgs(args); err == nil || !strings.Contains(err.Error(), "同批输出路径冲突") {
			t.Fatalf("冲突未拒绝: %v", err)
		}
	}
	if entries, err := os.ReadDir(dest); err != nil || len(entries) != 0 {
		t.Fatal("预检不应写盘")
	}
	if runtime.GOOS == "windows" {
		if destinationKey("C:/Data/./ABC.yaml") != destinationKey("c:\\data\\abc.YAML") {
			t.Fatal("大小写与分隔符未归一")
		}
	}
}

func TestConvertLiteralAndFlags(t *testing.T) {
	dir := t.TempDir()
	path := writeFixture(t, dir, "小 样[1].json", "{}")
	writeFixture(t, dir, "小 样1.json", "{}")
	o, _, err := ParseArgs([]string{"--convert", path, "--to=ndjson", "--stdout"})
	if err != nil || len(o.Jobs) != 1 || o.Jobs[0].Input != path {
		t.Fatalf("方括号字面路径：%+v %v", o, err)
	}
	for _, extra := range [][]string{
		{"--out", filepath.Join(dir, "未建目录") + "/"},
		{"--out", filepath.Join(dir, "未建目录") + string(os.PathSeparator)},
		{"--out", dir, "--stdout"}, {"--out="}, {"--out", "--stdout"}, {"--to", "yaml"}, {"--bogus"},
	} {
		if _, _, err := ParseArgs(append([]string{"--convert", path, "-t", "csv"}, extra...)); err == nil {
			t.Fatalf("应拒绝 %v", extra)
		}
	}
	if _, mode, err := ParseArgs([]string{"agent", "-t"}); mode || err != nil {
		t.Fatal("不是转换模式")
	}
}

func TestFinishUsesValidatedOptions(t *testing.T) {
	for _, force := range []bool{false, true} {
		dir := t.TempDir()
		src := writeFixture(t, dir, "输入.json", "{}")
		args := []string{"--convert", src, "-t", "yaml"}
		if force {
			args = append(args, "--force")
		}
		o, _, err := ParseArgs(args)
		if err != nil {
			t.Fatal(err)
		}
		dst := writeFixture(t, dir, "输入.yaml", "先写入")
		var stdout, stderr bytes.Buffer
		valid := Payload{Results: []Result{{Input: src, Output: dst, Content: "后写入"}}}
		for _, bad := range []Payload{{}, {Stdout: true, Results: valid.Results}, {Results: []Result{{Input: src, Output: src, Content: "错误"}}}} {
			if code, _ := o.Finish(bad, &stdout, &stderr); code == 0 {
				t.Fatal("清单不匹配竟成功")
			}
		}
		code, err := o.Finish(valid, &stdout, &stderr)
		if (code == 0) != force || (err == nil) != force {
			t.Fatalf("force=%v code=%v err=%v", force, code, err)
		}
		want := "先写入"
		if force {
			want = "后写入"
		}
		if data, err := os.ReadFile(dst); err != nil || string(data) != want {
			t.Fatalf("得到 %q，预期 %q", data, want)
		}
		if data, err := os.ReadFile(src); err != nil || string(data) != "{}" {
			t.Fatal("源文件被改写")
		}
		if entries, err := os.ReadDir(dir); err != nil || len(entries) != 2 {
			t.Fatal("临时文件未清理")
		}
	}
}
