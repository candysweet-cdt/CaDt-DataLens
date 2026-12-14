package fileio

// 通过编辑器实际调用的 Files 方法验证打开、保存、再打开。
// 磁盘仅使用各子测试的临时目录，失败路径也要核对原始字节。

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"datalens/internal/chardec"
)

func TestSaveDocumentLossless(t *testing.T) {
	f := &Files{}
	for _, tc := range []struct{ enc, edit string }{
		{"gbk", "中文😀"},
		{"iso-8859-1", "café中文"},
		{"us-ascii", "café"},
	} {
		t.Run(tc.enc, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "old.txt")
			const original = "original\r\n"
			if err := os.WriteFile(path, []byte(original), 0o644); err != nil {
				t.Fatal(err)
			}
			opened, err := f.OpenFile(path, tc.enc)
			if err != nil {
				t.Fatal(err)
			}
			if f.CheckEncoding(tc.edit, tc.enc) {
				t.Fatal("菜单与保存必须使用相同的可表示性判据")
			}
			result, err := f.SaveFileChecked(path, tc.edit, opened.Eol, false, tc.enc, opened.Mtime)
			if result != nil || err == nil {
				t.Errorf("普通保存应拒绝有损写入，result=%+v err=%v", result, err)
			} else if !strings.Contains(err.Error(), "UTF-8") {
				t.Errorf("错误应提示用户改用 UTF-8，got %v", err)
			}
			if err := f.SaveFile(path, tc.edit, "lf", false, tc.enc); err == nil {
				t.Error("另存为不能覆盖存在的目标")
			}
			got, err := os.ReadFile(path)
			if err != nil || string(got) != original {
				t.Errorf("原文件被修改：%q, %v", got, err)
			}
			fresh := filepath.Join(filepath.Dir(path), "new.txt")
			if err := f.SaveFile(fresh, tc.edit, "lf", false, tc.enc); err == nil {
				t.Error("首次保存也不能偷偷替换字符")
			}
			if _, err := os.Stat(fresh); !os.IsNotExist(err) {
				t.Errorf("不应创建空文件：%v", err)
			}
			if err := f.SaveFile(fresh, tc.edit+"\n", "crlf", true, "utf-8"); err != nil {
				t.Fatal(err)
			}
			roundtrip, err := f.OpenFile(fresh, "auto")
			if err != nil || roundtrip == nil || !roundtrip.HasBom || roundtrip.Content != tc.edit+"\r\n" {
				t.Fatalf("改用 UTF-8 后应能无损保存：%+v, %v", roundtrip, err)
			}
		})
	}
}

func TestOpenAutoGB18030(t *testing.T) {
	f := &Files{}
	const original = "记录,备注\r\n第一行,𠀀😀\r\n"
	raw, err := chardec.EncodeString(original, "gb18030")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "demo.csv")
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, enc := range []string{"auto", "", "gb18030"} {
		opened, err := f.OpenFile(path, enc)
		if err != nil || opened == nil || opened.Enc != "gb18030" || opened.Content != original || opened.Eol != "crlf" {
			t.Errorf("编码 %q 打开错误：%+v err=%v", enc, opened, err)
			continue
		}
		result, err := f.SaveFileChecked(path, opened.Content, opened.Eol, opened.HasBom, opened.Enc, opened.Mtime)
		if err != nil || result == nil || !result.OK {
			t.Fatalf("保存失败：%+v err=%v", result, err)
		}
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, raw) {
			t.Fatalf("原始字节未保留：%x err=%v", got, err)
		}
	}
	forced, err := f.OpenFile(path, "gbk")
	if err != nil || forced == nil || forced.Enc != "gbk" {
		t.Fatalf("不得覆盖手动指定编码：%+v err=%v", forced, err)
	}
	if err := os.WriteFile(path, []byte{0x81, 0x31, 0x81}, 0o644); err != nil {
		t.Fatal(err)
	}
	broken, err := f.OpenFile(path, "auto")
	if err != nil || broken == nil || broken.Enc == "gb18030" {
		t.Fatalf("不完整的四字节片段不应触发改判：%+v err=%v", broken, err)
	}
}

func TestSaveCheckedKeepsLiteralPath(t *testing.T) {
	f := &Files{}
	bare := filepath.Join(t.TempDir(), "notes.txt")
	literal := bare + "\u3000"
	stamp := time.Unix(1700000000, 0)
	for _, pair := range [][2]string{{bare, "neighbor"}, {literal, "mine"}} {
		if err := os.WriteFile(pair[0], []byte(pair[1]), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(pair[0], stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	a, err := os.Stat(bare)
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.Stat(literal)
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(a, b) {
		t.Skip("文件系统不区分尾部全角空格")
	}
	opened, err := f.OpenFile(literal, "auto")
	if err != nil || opened == nil || opened.Content != "mine" {
		t.Fatalf("OpenFile=%+v, %v", opened, err)
	}
	st, err := f.GetFileStat(opened.Path)
	if err != nil || st == nil || st.Size != opened.Size || st.Mtime != opened.Mtime {
		t.Errorf("GetFileStat 没有使用打开时的精确路径：%+v, %v", st, err)
	}
	result, err := f.SaveFileChecked(opened.Path, "updated", "lf", false, "utf-8", opened.Mtime)
	if err != nil || result == nil || !result.OK {
		t.Fatalf("SaveFileChecked=%+v, %v", result, err)
	}
	for _, pair := range [][2]string{{bare, "neighbor"}, {literal, "updated"}} {
		got, err := os.ReadFile(pair[0])
		if err != nil || string(got) != pair[1] {
			t.Errorf("保存写错目标：%q = %q，期望 %q，err=%v", pair[0], got, pair[1], err)
		}
	}
}

// 与文档保存共用的老转码入口（补丁等）仍使用它们原来的替换策略，
// 显式检查编辑器严格模式没有影响这些调用者。
func TestDocumentEncodingBoundaries(t *testing.T) {
	original := strings.Repeat("普通中文", 1023) + "𠀀\r\n" + strings.Repeat("🍊", 1025)
	raw, err := chardec.EncodeString(original, "gb18030")
	if err != nil {
		t.Fatal(err)
	}
	text, enc, err := chardec.DecodeDocumentBytes(raw, "auto")
	if err != nil || enc != "gb18030" || text != original {
		t.Fatalf("跨块自动识别错误：%q，长度 %d，err=%v", enc, len(text), err)
	}
	_, enc, err = chardec.DecodeDocumentBytes(append(raw, 0x81), "auto")
	if err != nil || enc == "gb18030" {
		t.Fatalf("不应接受末尾损坏的内容：%q，%v", enc, err)
	}
	converted, err := chardec.BuildSaveBytes("😀", "lf", false, "gbk")
	if err != nil || !bytes.Equal(converted, []byte{0x1a}) {
		t.Fatalf("通用转码策略不应受影响：%x，%v", converted, err)
	}
	if _, err := chardec.BuildDocumentBytes(strings.Repeat("正常", 10000)+"😀", "lf", false, "gbk"); err == nil {
		t.Error("超出首块的不可表示字符也应阻止文档写盘")
	}
}
